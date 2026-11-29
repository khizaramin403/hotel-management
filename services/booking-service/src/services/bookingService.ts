import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type AuthUser,
  type Logger,
} from "@hotel/service-kit";
import {
  calcTotals,
  ERROR_CODE,
  nightsBetween,
  type Booking,
  type CreateBookingInput,
} from "@hotel/shared";
import type { Pool } from "pg";
import { bookingModel, type CreateBookingRecordInput } from "../models/bookingModel";
import type { DbExecutor } from "../models/types";
import { createRoomClient, type RoomClient } from "./roomClient";

const PENDING_EXPIRY_MS = 15 * 60 * 1000;

export interface BookingServiceBookingRepo {
  create(db: DbExecutor, input: CreateBookingRecordInput): Promise<Booking>;
  findByIdempotencyKey(
    db: DbExecutor,
    userId: number,
    idempotencyKey: string,
  ): Promise<Booking | null>;
}

export interface BookingServiceOptions {
  bookings?: Partial<BookingServiceBookingRepo>;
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
  };
}
