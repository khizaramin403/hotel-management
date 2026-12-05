import crypto from "node:crypto";
import { createLogger, type AuthUser } from "@hotel/service-kit";
import { JOB_NAME, type Booking, type Payment, type Room } from "@hotel/shared";
import { UnrecoverableError } from "bullmq";
import type { DbExecutor } from "../models/types";
import {
  expirePendingBooking,
  processMaintenanceBookingJob,
  sweepExpiredPendingBookings,
} from "./bookingExpiryService";
import {
  buildExpireJobId,
  createBookingHooks,
  PENDING_EXPIRY_MS,
  type MaintenanceQueueLike,
  type NotificationsQueueLike,
} from "./bookingHooks";
import { createBookingService } from "./bookingService";
import type { RoomClient } from "./roomClient";
import { signWebhookPayload } from "./webhookSignature";

const TEST_WEBHOOK_SECRET = "test-webhook-secret-for-queues-123";

function createMockQueues() {
  const notificationsAdded: Array<{ name: string; data: unknown; opts?: unknown }> = [];
  const maintenanceAdded: Array<{ name: string; data: unknown; opts?: unknown }> = [];
  const maintenanceRemoved: string[] = [];

  const notificationsQueue: NotificationsQueueLike = {
    async add(name, data, opts) {
      notificationsAdded.push({ name, data, opts });
    },
  };

  const maintenanceQueue: MaintenanceQueueLike = {
    async add(name, data, opts) {
      maintenanceAdded.push({ name, data, opts });
    },
    async remove(jobId) {
      maintenanceRemoved.push(jobId);
      return 1;
    },
  };

  return {
    notificationsQueue,
    maintenanceQueue,
    notificationsAdded,
    maintenanceAdded,
    maintenanceRemoved,
  };
}

function createInMemoryBookingRepos() {
  const bookingsMap = new Map<number, Booking & { guestEmail: string | null; idempotencyKey: string | null }>();
  const paymentsMap = new Map<number, Payment>();
  let nextBookingId = 100;
  let nextPaymentId = 500;

  const stripInternal = (
    row: Booking & { guestEmail: string | null; idempotencyKey: string | null },
  ): Booking => {
    const { guestEmail: _email, idempotencyKey: _idem, ...publicBooking } = row;
    void _email;
    void _idem;
    const latestPayment = Array.from(paymentsMap.values())
      .filter((p) => p.bookingId === row.id)
      .sort((a, b) => b.id - a.id)[0];
    return {
      ...publicBooking,
      payment: latestPayment ? { id: latestPayment.id, status: latestPayment.status } : null,
    };
  };

  const bookingsRepo = {
    async create(_db: DbExecutor, input: Parameters<typeof import("../models/bookingModel").createBooking>[1]) {
      const id = ++nextBookingId;
      const record = {
        id,
        userId: input.userId,
        guestName: input.guestName,
        guestEmail: input.guestEmail ?? null,
        roomId: input.roomId,
        roomNumber: input.roomNumber,
        roomType: input.roomType,
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        guests: input.guests,
        nights: input.nights,
        subtotal: input.subtotal,
        taxAmount: input.taxAmount,
        totalPrice: input.totalPrice,
        status: input.status ?? "pending",
        expiresAt: input.expiresAt ? input.expiresAt.toISOString() : null,
        createdAt: new Date().toISOString(),
        payment: null,
        idempotencyKey: input.idempotencyKey ?? null,
      };
      bookingsMap.set(id, record);
      return stripInternal(record);
    },
    async findById(_db: DbExecutor, id: number) {
      const row = bookingsMap.get(id);
      return row ? stripInternal(row) : null;
    },
    async findByIdForUpdate(_db: DbExecutor, id: number) {
      const row = bookingsMap.get(id);
      return row ? stripInternal(row) : null;
    },
    async findByIdempotencyKey(_db: DbExecutor, userId: number, idempotencyKey: string) {
      for (const row of bookingsMap.values()) {
        if (row.userId === userId && row.idempotencyKey === idempotencyKey) {
          return stripInternal(row);
        }
      }
      return null;
    },
    async findGuestEmailById(_db: DbExecutor, id: number) {
      return bookingsMap.get(id)?.guestEmail ?? null;
    },
    async listByUser() {
      return { items: [], meta: { page: 1, limit: 10, total: 0, totalPages: 0 } };
    },
    async listAll() {
      return { items: [], meta: { page: 1, limit: 10, total: 0, totalPages: 0 } };
    },
    async updateStatus(
      _db: DbExecutor,
      id: number,
      status: Booking["status"],
      options: { clearExpiresAt?: boolean } = {},
    ) {
      const row = bookingsMap.get(id);
      if (!row) return null;
      row.status = status;
      if (options.clearExpiresAt) {
        row.expiresAt = null;
      }
      return stripInternal(row);
    },
    async findUnavailableRoomIds() {
      return [];
    },
    async getSalesReport(db: DbExecutor, from: string, to: string) {
      void db;
      return { from, to, totalRevenue: 0, bookingCount: 0, daily: [] };
    },
    async getOccupancyReport(db: DbExecutor, from: string, to: string) {
      void db;
      return { from, to, occupancyRate: 0, roomNights: 0, availableRoomNights: 0, daily: [] };
    },
    async cancelExpiredPendingBookings(_db: DbExecutor, asOf: Date = new Date()) {
      const cancelledIds: number[] = [];
      for (const row of bookingsMap.values()) {
        if (
          row.status === "pending" &&
          row.expiresAt !== null &&
          Date.parse(row.expiresAt) <= asOf.getTime()
        ) {
          row.status = "cancelled";
          row.expiresAt = null;
          cancelledIds.push(row.id);
        }
      }
      return cancelledIds;
    },
  };

  const paymentsRepo = {
    async create(_db: DbExecutor, input: { bookingId: number; amount: number; status?: Payment["status"] }) {
      const id = ++nextPaymentId;
      const payment: Payment = {
        id,
        bookingId: input.bookingId,
        amount: input.amount,
        status: input.status ?? "pending",
        providerRef: null,
      };
      paymentsMap.set(id, payment);
      return payment;
    },
    async findById(_db: DbExecutor, id: number) {
      return paymentsMap.get(id) ?? null;
    },
    async findByIdForUpdate(_db: DbExecutor, id: number) {
      return paymentsMap.get(id) ?? null;
    },
    async findByBookingId(_db: DbExecutor, bookingId: number) {
      return (
        Array.from(paymentsMap.values())
          .filter((p) => p.bookingId === bookingId)
          .sort((a, b) => b.id - a.id)[0] ?? null
      );
    },
    async updateStatus(
      _db: DbExecutor,
      id: number,
      status: Payment["status"],
      providerRef?: string | null,
    ) {
      const p = paymentsMap.get(id);
      if (!p) return null;
      p.status = status;
      if (providerRef !== undefined) p.providerRef = providerRef;
      return p;
    },
    async markRefundedByBookingId(_db: DbExecutor, bookingId: number) {
      for (const p of paymentsMap.values()) {
        if (p.bookingId === bookingId && p.status === "paid") {
          p.status = "refunded";
          return p;
        }
      }
      return null;
    },
  };

  return { bookingsMap, paymentsMap, bookingsRepo, paymentsRepo };
}

describe("Booking queues, delayed expiry, and safety sweep", () => {
  const logger = createLogger("booking-queues-test", { level: "silent", pretty: false });
  const fakeDb = {} as DbExecutor;
  const guestUser: AuthUser = {
    id: 42,
    role: "guest",
    name: "Sara Khan",
    email: "sara@example.com",
  };
  const sampleRoom: Room = {
    id: 1,
    number: "201",
    type: "Deluxe",
    pricePerNight: 15000,
    capacity: 3,
    facilities: ["Wi-Fi"],
    description: "Deluxe room",
    isActive: true,
    coverImage: null,
  };
  const roomClient: RoomClient = {
    async getRoomById() {
      return sampleRoom;
    },
    async getActiveRoomCount() {
      return 10;
    },
  };

  it("snapshots guest_email without returning it in API shape, schedules 15m expire-<id>, and enqueues booking.confirmed on payment", async () => {
    const queues = createMockQueues();
    const { bookingsMap, bookingsRepo, paymentsRepo } = createInMemoryBookingRepos();
    const hooks = createBookingHooks({
      notificationsQueue: queues.notificationsQueue,
      maintenanceQueue: queues.maintenanceQueue,
      logger,
    });

    const service = createBookingService(fakeDb, {
      bookings: bookingsRepo,
      payments: paymentsRepo,
      hooks,
      roomClient,
      paymentWebhookSecret: TEST_WEBHOOK_SECRET,
      logger,
    });

    const idempotencyKey = crypto.randomUUID();
    const created = await service.createBooking(
      guestUser,
      {
        roomId: 1,
        checkIn: "2028-05-10",
        checkOut: "2028-05-12",
        guests: 2,
      },
      idempotencyKey,
    );

    expect(created.isReplay).toBe(false);
    // guest_email is stored internally but never returned on Booking object
    expect(bookingsMap.get(created.booking.id)?.guestEmail).toBe("sara@example.com");
    expect("guestEmail" in created.booking).toBe(false);
    expect("guest_email" in created.booking).toBe(false);

    // Delayed expiry job scheduled for 15 minutes with jobId expire-<bookingId>
    expect(queues.maintenanceAdded).toEqual([
      {
        name: JOB_NAME.BOOKING_EXPIRE,
        data: { bookingId: created.booking.id },
        opts: {
          delay: PENDING_EXPIRY_MS,
          jobId: buildExpireJobId(created.booking.id),
        },
      },
    ]);

    // Replay must not enqueue a second delayed job
    const replayed = await service.createBooking(
      guestUser,
      {
        roomId: 1,
        checkIn: "2028-05-10",
        checkOut: "2028-05-12",
        guests: 2,
      },
      idempotencyKey,
    );
    expect(replayed.isReplay).toBe(true);
    expect(queues.maintenanceAdded).toHaveLength(1);

    // Start payment + webhook paid -> confirms booking, enqueues booking.confirmed, removes expire-<id>
    const payment = await service.startPayment(guestUser, created.booking.id);
    const rawWebhook = Buffer.from(
      JSON.stringify({
        paymentId: payment.paymentId,
        bookingId: created.booking.id,
        status: "paid",
        providerRef: "demo_ref_1",
      }),
      "utf8",
    );
    const sig = signWebhookPayload(rawWebhook, TEST_WEBHOOK_SECRET);
    await service.handlePaymentWebhook(rawWebhook, sig);

    expect(queues.notificationsAdded).toHaveLength(1);
    expect(queues.notificationsAdded[0]).toEqual({
      name: JOB_NAME.BOOKING_CONFIRMED,
      data: {
        bookingId: created.booking.id,
        userId: 42,
        guestName: "Sara Khan",
        guestEmail: "sara@example.com",
        roomNumber: "201",
        roomType: "Deluxe",
        checkIn: "2028-05-10",
        checkOut: "2028-05-12",
        nights: 2,
        totalPrice: 33000,
      },
      opts: undefined,
    });
    expect(queues.maintenanceRemoved).toEqual([`expire-${created.booking.id}`]);

    // Cancelling confirmed booking enqueues booking.cancelled (refunded: true) and removes expire-<id>
    await service.cancelBooking(guestUser, created.booking.id);
    expect(queues.notificationsAdded).toHaveLength(2);
    expect(queues.notificationsAdded[1]).toEqual({
      name: JOB_NAME.BOOKING_CANCELLED,
      data: {
        bookingId: created.booking.id,
        userId: 42,
        guestName: "Sara Khan",
        guestEmail: "sara@example.com",
        roomNumber: "201",
        roomType: "Deluxe",
        checkIn: "2028-05-10",
        checkOut: "2028-05-12",
        totalPrice: 33000,
        refunded: true,
      },
      opts: undefined,
    });
    expect(queues.maintenanceRemoved).toEqual([
      `expire-${created.booking.id}`,
      `expire-${created.booking.id}`,
    ]);
  });

  it("expirePendingBooking and booking.expire worker cancel only pending bookings inside a FOR UPDATE transaction", async () => {
    const { bookingsMap, bookingsRepo } = createInMemoryBookingRepos();
    const pending = await bookingsRepo.create(fakeDb, {
      userId: 1,
      guestName: "Pending Guest",
      guestEmail: "pending@example.com",
      roomId: 1,
      roomNumber: "101",
      roomType: "Single",
      checkIn: "2028-06-01",
      checkOut: "2028-06-02",
      guests: 1,
      nights: 1,
      subtotal: 6000,
      taxAmount: 600,
      totalPrice: 6600,
      status: "pending",
      expiresAt: new Date(Date.now() - 1000),
    });

    const confirmed = await bookingsRepo.create(fakeDb, {
      userId: 2,
      guestName: "Confirmed Guest",
      guestEmail: "confirmed@example.com",
      roomId: 2,
      roomNumber: "102",
      roomType: "Single",
      checkIn: "2028-06-01",
      checkOut: "2028-06-02",
      guests: 1,
      nights: 1,
      subtotal: 6000,
      taxAmount: 600,
      totalPrice: 6600,
      status: "confirmed",
      expiresAt: null,
    });

    const findForUpdateSpy = jest.spyOn(bookingsRepo, "findByIdForUpdate");
    const updateStatusSpy = jest.spyOn(bookingsRepo, "updateStatus");

    // Pending booking -> cancelled and expires_at cleared
    const didExpirePending = await processMaintenanceBookingJob(
      JOB_NAME.BOOKING_EXPIRE,
      { bookingId: pending.id },
      fakeDb,
      { repo: bookingsRepo, logger },
    );
    expect(didExpirePending).toBe(true);
    expect(findForUpdateSpy).toHaveBeenCalledWith(fakeDb, pending.id);
    expect(bookingsMap.get(pending.id)?.status).toBe("cancelled");
    expect(bookingsMap.get(pending.id)?.expiresAt).toBeNull();

    // Confirmed booking -> untouched
    updateStatusSpy.mockClear();
    const didExpireConfirmed = await expirePendingBooking(fakeDb, confirmed.id, {
      repo: bookingsRepo,
      logger,
    });
    expect(didExpireConfirmed).toBe(false);
    expect(updateStatusSpy).not.toHaveBeenCalled();
    expect(bookingsMap.get(confirmed.id)?.status).toBe("confirmed");

    // Non-existent booking -> returns false
    expect(
      await expirePendingBooking(fakeDb, 999999, { repo: bookingsRepo, logger }),
    ).toBe(false);

    // Invalid job payload -> throws UnrecoverableError
    await expect(
      processMaintenanceBookingJob(JOB_NAME.BOOKING_EXPIRE, { bookingId: "bad" }, fakeDb, {
        repo: bookingsRepo,
        logger,
      }),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it("sweepExpiredPendingBookings cancels only past-due pending bookings and is idempotent", async () => {
    const { bookingsMap, bookingsRepo } = createInMemoryBookingRepos();
    const now = new Date("2028-06-01T12:00:00.000Z");

    const expiredPending = await bookingsRepo.create(fakeDb, {
      userId: 10,
      guestName: "Expired Pending",
      roomId: 1,
      roomNumber: "101",
      roomType: "Single",
      checkIn: "2028-07-01",
      checkOut: "2028-07-02",
      guests: 1,
      nights: 1,
      subtotal: 6000,
      taxAmount: 600,
      totalPrice: 6600,
      status: "pending",
      expiresAt: new Date("2028-06-01T11:50:00.000Z"),
    });

    const activePending = await bookingsRepo.create(fakeDb, {
      userId: 11,
      guestName: "Active Pending",
      roomId: 2,
      roomNumber: "102",
      roomType: "Single",
      checkIn: "2028-07-01",
      checkOut: "2028-07-02",
      guests: 1,
      nights: 1,
      subtotal: 6000,
      taxAmount: 600,
      totalPrice: 6600,
      status: "pending",
      expiresAt: new Date("2028-06-01T12:10:00.000Z"),
    });

    const confirmed = await bookingsRepo.create(fakeDb, {
      userId: 12,
      guestName: "Confirmed",
      roomId: 3,
      roomNumber: "103",
      roomType: "Double",
      checkIn: "2028-07-01",
      checkOut: "2028-07-02",
      guests: 2,
      nights: 1,
      subtotal: 8000,
      taxAmount: 800,
      totalPrice: 8800,
      status: "confirmed",
      expiresAt: null,
    });

    // First sweep cancels only expiredPending
    const firstSweepIds = await sweepExpiredPendingBookings(fakeDb, {
      asOf: now,
      repo: bookingsRepo,
      logger,
    });
    expect(firstSweepIds).toEqual([expiredPending.id]);
    expect(bookingsMap.get(expiredPending.id)?.status).toBe("cancelled");
    expect(bookingsMap.get(expiredPending.id)?.expiresAt).toBeNull();
    expect(bookingsMap.get(activePending.id)?.status).toBe("pending");
    expect(bookingsMap.get(confirmed.id)?.status).toBe("confirmed");

    // Second sweep is an idempotent no-op
    const secondSweepIds = await sweepExpiredPendingBookings(fakeDb, {
      asOf: now,
      repo: bookingsRepo,
      logger,
    });
    expect(secondSweepIds).toEqual([]);
  });
});
