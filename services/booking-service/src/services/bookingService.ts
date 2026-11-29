import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  type AuthUser,
  type Logger,
} from "@hotel/service-kit";
import {
  calcTotals,
  canTransitionBookingStatus,
  ERROR_CODE,
  nightsBetween,
  type Booking,
  type BookingsQuery,
  type BookingStatus,
  type CreateBookingInput,
  type PaginationMeta,
  type Payment,
} from "@hotel/shared";
import type { Pool } from "pg";
import {
  bookingModel,
  type CreateBookingRecordInput,
  type ListAllBookingsFilters,
  type ListUserBookingsFilters,
} from "../models/bookingModel";
import { paymentModel } from "../models/paymentModel";
import type { DbExecutor } from "../models/types";
import { createRoomClient, type RoomClient } from "./roomClient";

const PENDING_EXPIRY_MS = 15 * 60 * 1000;

export interface BookingServiceBookingRepo {
  create(db: DbExecutor, input: CreateBookingRecordInput): Promise<Booking>;
  findById(db: DbExecutor, id: number): Promise<Booking | null>;
  findByIdForUpdate(db: DbExecutor, id: number): Promise<Booking | null>;
  findByIdempotencyKey(
    db: DbExecutor,
    userId: number,
    idempotencyKey: string,
  ): Promise<Booking | null>;
  listByUser(
    db: DbExecutor,
    userId: number,
    filters?: ListUserBookingsFilters,
  ): Promise<{ items: Booking[]; meta: PaginationMeta }>;
  listAll(
    db: DbExecutor,
    filters?: ListAllBookingsFilters,
  ): Promise<{ items: Booking[]; meta: PaginationMeta }>;
  updateStatus(
    db: DbExecutor,
    id: number,
    status: BookingStatus,
    options?: { clearExpiresAt?: boolean },
  ): Promise<Booking | null>;
}

export interface BookingServicePaymentRepo {
  markRefundedByBookingId(db: DbExecutor, bookingId: number): Promise<Payment | null>;
}

export interface BookingServiceOptions {
  bookings?: Partial<BookingServiceBookingRepo>;
  payments?: Partial<BookingServicePaymentRepo>;
  roomClient?: RoomClient;
  roomServiceUrl?: string;
  internalKey?: string;
  logger?: Logger;
  now?: () => Date;
}

export interface CreateBookingResult {
  booking: Booking;
  isReplay: boolean;
}

export interface BookingService {
  createBooking(
    user: AuthUser,
    input: CreateBookingInput,
    idempotencyKey: string,
  ): Promise<CreateBookingResult>;
  listMyBookings(
    userId: number,
    query: BookingsQuery,
  ): Promise<{ items: Booking[]; meta: PaginationMeta }>;
  getBookingById(user: AuthUser, id: number): Promise<Booking>;
  cancelBooking(user: AuthUser, id: number): Promise<Booking>;
  listAllBookings(query: BookingsQuery): Promise<{ items: Booking[]; meta: PaginationMeta }>;
  updateBookingStatus(id: number, nextStatus: "checked_in" | "checked_out"): Promise<Booking>;
}

function getPgErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isPool(db: DbExecutor): db is Pool {
  return "connect" in db && typeof db.connect === "function";
}

async function withTransaction<T>(
  db: DbExecutor,
  fn: (executor: DbExecutor) => Promise<T>,
): Promise<T> {
  if (!isPool(db)) {
    return fn(db);
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Creates the booking business-logic service using the provided database executor and room client. */
export function createBookingService(
  db: DbExecutor,
  options: BookingServiceOptions = {},
): BookingService {
  const bookings: BookingServiceBookingRepo = options.bookings
    ? { ...bookingModel, ...options.bookings }
    : bookingModel;
  const payments: BookingServicePaymentRepo = options.payments
    ? { ...paymentModel, ...options.payments }
    : paymentModel;
  const roomClient =
    options.roomClient ??
    createRoomClient({
      baseUrl: options.roomServiceUrl,
      internalKey: options.internalKey,
      logger: options.logger,
    });
  const now = options.now ?? (() => new Date());

  return {
    async createBooking(
      user: AuthUser,
      input: CreateBookingInput,
      idempotencyKey: string,
    ): Promise<CreateBookingResult> {
      const existing = await bookings.findByIdempotencyKey(db, user.id, idempotencyKey);
      if (existing) {
        return { booking: existing, isReplay: true };
      }

      const currentTime = now();
      const todayUtc = currentTime.toISOString().slice(0, 10);
      if (input.checkIn < todayUtc) {
        throw new ValidationError(
          [{ field: "checkIn", message: "Check-in date cannot be in the past" }],
          "Invalid input",
        );
      }

      const room = await roomClient.getRoomById(input.roomId);
      if (!room || !room.isActive) {
        throw new NotFoundError("Room not found");
      }

      if (input.guests > room.capacity) {
        throw new ValidationError(
          [{ field: "guests", message: `Room capacity is ${room.capacity} guests` }],
          "Invalid input",
        );
      }

      const nights = nightsBetween(input.checkIn, input.checkOut);
      const { subtotal, taxAmount, totalPrice } = calcTotals(nights, room.pricePerNight);
      const expiresAt = new Date(currentTime.getTime() + PENDING_EXPIRY_MS);

      try {
        const booking = await withTransaction(db, (tx) =>
          bookings.create(tx, {
            userId: user.id,
            guestName: user.name,
            roomId: room.id,
            roomNumber: room.number,
            roomType: room.type,
            checkIn: input.checkIn,
            checkOut: input.checkOut,
            guests: input.guests,
            nights,
            subtotal,
            taxAmount,
            totalPrice,
            status: "pending",
            expiresAt,
            idempotencyKey,
          }),
        );
        return { booking, isReplay: false };
      } catch (error: unknown) {
        const pgCode = getPgErrorCode(error);
        if (pgCode === "23505" || pgCode === "23P01") {
          const replayed = await bookings.findByIdempotencyKey(db, user.id, idempotencyKey);
          if (replayed) {
            return { booking: replayed, isReplay: true };
          }
        }
        if (pgCode === "23P01") {
          throw new ConflictError(
            "Room is not available for these dates",
            ERROR_CODE.ROOM_NOT_AVAILABLE,
          );
        }
        throw error;
      }
    },

    listMyBookings(
      userId: number,
      query: BookingsQuery,
    ): Promise<{ items: Booking[]; meta: PaginationMeta }> {
      return bookings.listByUser(db, userId, {
        statuses: query.status,
        page: query.page,
        limit: query.limit,
      });
    },

    async getBookingById(user: AuthUser, id: number): Promise<Booking> {
      const booking = await bookings.findById(db, id);
      if (!booking) {
        throw new NotFoundError("Booking not found");
      }

      if (user.role === "guest" && booking.userId !== user.id) {
        throw new ForbiddenError("Access denied");
      }

      return booking;
    },

    cancelBooking(user: AuthUser, id: number): Promise<Booking> {
      return withTransaction(db, async (tx) => {
        const existing = await bookings.findByIdForUpdate(tx, id);
        if (!existing) {
          throw new NotFoundError("Booking not found");
        }

        if (user.role === "guest" && existing.userId !== user.id) {
          throw new ForbiddenError("Access denied");
        }

        if (!canTransitionBookingStatus(existing.status, "cancelled")) {
          throw new ConflictError(
            "Booking cannot be cancelled in its current status",
            ERROR_CODE.INVALID_STATE,
          );
        }

        await payments.markRefundedByBookingId(tx, id);
        const updated = await bookings.updateStatus(tx, id, "cancelled", {
          clearExpiresAt: true,
        });
        if (!updated) {
          throw new NotFoundError("Booking not found");
        }

        return updated;
      });
    },

    listAllBookings(query: BookingsQuery): Promise<{ items: Booking[]; meta: PaginationMeta }> {
      return bookings.listAll(db, {
        statuses: query.status,
        from: query.from,
        to: query.to,
        q: query.q,
        page: query.page,
        limit: query.limit,
      });
    },

    updateBookingStatus(id: number, nextStatus: "checked_in" | "checked_out"): Promise<Booking> {
      return withTransaction(db, async (tx) => {
        const existing = await bookings.findByIdForUpdate(tx, id);
        if (!existing) {
          throw new NotFoundError("Booking not found");
        }

        if (!canTransitionBookingStatus(existing.status, nextStatus)) {
          throw new ConflictError(
            `Cannot transition booking from ${existing.status} to ${nextStatus}`,
            ERROR_CODE.INVALID_STATE,
          );
        }

        const updated = await bookings.updateStatus(tx, id, nextStatus);
        if (!updated) {
          throw new NotFoundError("Booking not found");
        }

        return updated;
      });
    },
  };
}
