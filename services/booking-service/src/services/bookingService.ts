import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthenticatedError,
  ValidationError,
  type AuthUser,
  type Logger,
} from "@hotel/service-kit";
import {
  calcTotals,
  canTransitionBookingStatus,
  ERROR_CODE,
  nightsBetween,
  paymentWebhookSchema,
  type Booking,
  type BookingsQuery,
  type BookingStatus,
  type CreateBookingInput,
  type PaginationMeta,
  type Payment,
  type PaymentStatus,
  type ReportQuery,
} from "@hotel/shared";
import type { Pool } from "pg";
import {
  bookingModel,
  type CreateBookingRecordInput,
  type ListAllBookingsFilters,
  type ListUserBookingsFilters,
  type OccupancyReportData,
  type SalesReportData,
} from "../models/bookingModel";
import { paymentModel, type CreatePaymentInput } from "../models/paymentModel";
import type { DbExecutor } from "../models/types";
import {
  defaultBookingHooks,
  PENDING_EXPIRY_MS,
  type BookingLifecycleHooks,
} from "./bookingHooks";
import { createRoomClient, type RoomClient } from "./roomClient";
import { signWebhookPayload, verifyWebhookSignature } from "./webhookSignature";

export interface BookingServiceBookingRepo {
  create(db: DbExecutor, input: CreateBookingRecordInput): Promise<Booking>;
  findById(db: DbExecutor, id: number): Promise<Booking | null>;
  findByIdForUpdate(db: DbExecutor, id: number): Promise<Booking | null>;
  findByIdempotencyKey(
    db: DbExecutor,
    userId: number,
    idempotencyKey: string,
  ): Promise<Booking | null>;
  findGuestEmailById?(db: DbExecutor, id: number): Promise<string | null>;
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
  findUnavailableRoomIds(db: DbExecutor, checkIn: string, checkOut: string): Promise<number[]>;
  getSalesReport(db: DbExecutor, from: string, to: string): Promise<SalesReportData>;
  getOccupancyReport(
    db: DbExecutor,
    from: string,
    to: string,
    activeRooms: number,
  ): Promise<OccupancyReportData>;
}

export interface BookingServicePaymentRepo {
  create(db: DbExecutor, input: CreatePaymentInput): Promise<Payment>;
  findById(db: DbExecutor, id: number): Promise<Payment | null>;
  findByIdForUpdate(db: DbExecutor, id: number): Promise<Payment | null>;
  findByBookingId(db: DbExecutor, bookingId: number): Promise<Payment | null>;
  updateStatus(
    db: DbExecutor,
    id: number,
    status: PaymentStatus,
    providerRef?: string | null,
  ): Promise<Payment | null>;
  markRefundedByBookingId(db: DbExecutor, bookingId: number): Promise<Payment | null>;
}

export interface BookingServiceOptions {
  bookings?: Partial<BookingServiceBookingRepo>;
  payments?: Partial<BookingServicePaymentRepo>;
  hooks?: Partial<BookingLifecycleHooks>;
  roomClient?: RoomClient;
  roomServiceUrl?: string;
  internalKey?: string;
  paymentWebhookSecret?: string;
  logger?: Logger;
  now?: () => Date;
}

export interface CreateBookingResult {
  booking: Booking;
  isReplay: boolean;
}

export interface StartPaymentResult {
  paymentId: number;
  amount: number;
  status: "pending";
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
  startPayment(user: AuthUser, bookingId: number): Promise<StartPaymentResult>;
  handlePaymentWebhook(rawBody: Buffer, signature: string | undefined): Promise<{ received: true }>;
  simulatePayment(paymentId: number, status: "paid" | "failed"): Promise<{ received: true }>;
  getUnavailableRoomIds(checkIn: string, checkOut: string): Promise<number[]>;
  getSalesReport(query: ReportQuery): Promise<SalesReportData>;
  getOccupancyReport(query: ReportQuery): Promise<OccupancyReportData>;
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
  const hooks: BookingLifecycleHooks = options.hooks
    ? { ...defaultBookingHooks, ...options.hooks }
    : defaultBookingHooks;
  const roomClient =
    options.roomClient ??
    createRoomClient({
      baseUrl: options.roomServiceUrl,
      internalKey: options.internalKey,
      logger: options.logger,
    });
  const logger = options.logger;
  const now = options.now ?? (() => new Date());

  function resolveWebhookSecret(): string {
    const secret = (
      options.paymentWebhookSecret ??
      process.env.PAYMENT_WEBHOOK_SECRET ??
      ""
    ).trim();
    if (secret.length === 0) {
      logger?.error("PAYMENT_WEBHOOK_SECRET is not configured");
      throw new AppError(500, ERROR_CODE.INTERNAL_ERROR, "Internal server error", {
        isOperational: false,
      });
    }
    return secret;
  }

  async function handlePaymentWebhook(
    rawBody: Buffer,
    signature: string | undefined,
  ): Promise<{ received: true }> {
    const secret = resolveWebhookSecret();
    if (!verifyWebhookSignature(rawBody, signature, secret)) {
      throw new UnauthenticatedError("Invalid webhook signature", ERROR_CODE.INVALID_SIGNATURE);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString("utf8"));
    } catch {
      throw new BadRequestError("Malformed JSON");
    }

    const validated = paymentWebhookSchema.safeParse(parsedJson);
    if (!validated.success) {
      const details = validated.error.issues.map((issue) => ({
        field: issue.path.length > 0 ? issue.path.map(String).join(".") : "body",
        message: issue.message,
      }));
      throw new ValidationError(details, "Invalid input");
    }

    const payload = validated.data;
    const currentTime = now();

    const confirmedBooking = await withTransaction(db, async (tx) => {
      const booking = await bookings.findByIdForUpdate(tx, payload.bookingId);
      if (!booking) {
        throw new NotFoundError("Booking not found");
      }

      const payment = await payments.findByIdForUpdate(tx, payload.paymentId);
      if (!payment || payment.bookingId !== payload.bookingId) {
        throw new NotFoundError("Payment not found");
      }

      // Repeated or already-refunded webhook deliveries are idempotent no-ops.
      if (
        payment.status === payload.status ||
        (payment.status === "refunded" && payload.status === "paid")
      ) {
        return null;
      }

      if (payment.status !== "pending") {
        logger?.warn(
          {
            paymentId: payment.id,
            bookingId: booking.id,
            currentPaymentStatus: payment.status,
            webhookStatus: payload.status,
          },
          "ignoring webhook for finalized payment",
        );
        return null;
      }

      if (payload.status === "failed") {
        await payments.updateStatus(tx, payment.id, "failed", payload.providerRef);
        return null;
      }

      const isExpired =
        booking.expiresAt !== null && Date.parse(booking.expiresAt) <= currentTime.getTime();
      if (booking.status === "pending" && !isExpired) {
        await payments.updateStatus(tx, payment.id, "paid", payload.providerRef);
        const confirmed = await bookings.updateStatus(tx, booking.id, "confirmed", {
          clearExpiresAt: true,
        });
        return confirmed;
      }

      await payments.updateStatus(tx, payment.id, "refunded", payload.providerRef);
      logger?.warn(
        {
          bookingId: booking.id,
          paymentId: payment.id,
          bookingStatus: booking.status,
          expiresAt: booking.expiresAt,
          providerRef: payload.providerRef,
        },
        "late payment received for cancelled or expired booking; marked refunded",
      );
      return null;
    });

    if (confirmedBooking) {
      const guestEmail =
        (await bookings.findGuestEmailById?.(db, confirmedBooking.id)) ?? null;
      await hooks.onBookingConfirmed(confirmedBooking, { guestEmail });
      await hooks.onBookingPaidOrCancelled?.(confirmedBooking.id);
    }

    return { received: true };
  }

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
            guestEmail: user.email,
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
        await hooks.onBookingCreated?.(booking);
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

    async cancelBooking(user: AuthUser, id: number): Promise<Booking> {
      const cancelledBooking = await withTransaction(db, async (tx) => {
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

      const guestEmail =
        (await bookings.findGuestEmailById?.(db, cancelledBooking.id)) ?? null;
      await hooks.onBookingCancelled(cancelledBooking, { guestEmail });
      await hooks.onBookingPaidOrCancelled?.(cancelledBooking.id);
      return cancelledBooking;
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

    startPayment(user: AuthUser, bookingId: number): Promise<StartPaymentResult> {
      const currentTime = now();
      return withTransaction(db, async (tx) => {
        const booking = await bookings.findByIdForUpdate(tx, bookingId);
        if (!booking) {
          throw new NotFoundError("Booking not found");
        }

        if (booking.userId !== user.id) {
          throw new ForbiddenError("Access denied");
        }

        const isExpired =
          booking.expiresAt !== null && Date.parse(booking.expiresAt) <= currentTime.getTime();
        if (booking.status !== "pending" || isExpired) {
          throw new ConflictError(
            "Only active pending bookings can be paid",
            ERROR_CODE.INVALID_STATE,
          );
        }

        const existingPayment = await payments.findByBookingId(tx, booking.id);
        const payment =
          existingPayment && existingPayment.status === "pending"
            ? existingPayment
            : await payments.create(tx, {
                bookingId: booking.id,
                amount: booking.totalPrice,
                status: "pending",
              });

        return {
          paymentId: payment.id,
          amount: payment.amount,
          status: "pending",
        };
      });
    },

    handlePaymentWebhook,

    async simulatePayment(
      paymentId: number,
      status: "paid" | "failed",
    ): Promise<{ received: true }> {
      const payment = await payments.findById(db, paymentId);
      if (!payment) {
        throw new NotFoundError("Payment not found");
      }

      const secret = resolveWebhookSecret();
      const payload = {
        paymentId: payment.id,
        bookingId: payment.bookingId,
        status,
        providerRef: `sim_${payment.id}_${now().getTime()}`,
      };
      const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
      const signature = signWebhookPayload(rawBody, secret);

      return handlePaymentWebhook(rawBody, signature);
    },

    getUnavailableRoomIds(checkIn: string, checkOut: string): Promise<number[]> {
      return bookings.findUnavailableRoomIds(db, checkIn, checkOut);
    },

    async getSalesReport(query: ReportQuery): Promise<SalesReportData> {
      return bookings.getSalesReport(db, query.from, query.to);
    },

    async getOccupancyReport(query: ReportQuery): Promise<OccupancyReportData> {
      const activeRooms = await roomClient.getActiveRoomCount();
      return bookings.getOccupancyReport(db, query.from, query.to, activeRooms);
    },
  };
}
