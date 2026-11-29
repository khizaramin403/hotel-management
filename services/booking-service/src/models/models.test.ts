import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createPool } from "@hotel/service-kit";
import { bookingSchema, paymentSchema } from "@hotel/shared";
import type { Pool, PoolClient } from "pg";
import { bookingModel } from "./bookingModel";
import { paymentModel } from "./paymentModel";

function loadDatabaseUrlFromRootEnv(): string {
  if (process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
  }

  let current = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, ".env");
    if (fs.existsSync(candidate)) {
      const content = fs.readFileSync(candidate, "utf8");
      for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith("#")) {
          continue;
        }
        const eqIndex = trimmed.indexOf("=");
        if (eqIndex <= 0) {
          continue;
        }
        const key = trimmed.slice(0, eqIndex).trim();
        let value = trimmed.slice(eqIndex + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
          (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
        ) {
          value = value.slice(1, -1);
        }
        if (key === "DATABASE_URL" && value) {
          return value;
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  throw new Error("DATABASE_URL is required to run booking-service model tests");
}

describe("bookingModel, paymentModel, and double-booking constraint (transactional dev DB)", () => {
  let pool: Pool;
  let client: PoolClient | undefined;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "bookings");
  });

  beforeEach(async () => {
    const conn = await pool.connect();
    try {
      await conn.query("BEGIN");
      client = conn;
    } catch (err) {
      conn.release();
      throw err;
    }
  });

  afterEach(async () => {
    if (!client) {
      return;
    }
    const activeClient = client;
    client = undefined;
    try {
      await activeClient.query("ROLLBACK");
    } finally {
      activeClient.release();
    }
  });

  function getClient(): PoolClient {
    if (!client) {
      throw new Error("Transaction client is not initialized");
    }
    return client;
  }

  async function expectPgErrorCode(
    tx: PoolClient,
    savepoint: string,
    fn: () => Promise<unknown>,
    code: string,
  ): Promise<void> {
    await tx.query(`SAVEPOINT ${savepoint}`);
    try {
      await expect(fn()).rejects.toMatchObject({ code });
    } finally {
      await tx.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await tx.query(`RELEASE SAVEPOINT ${savepoint}`);
    }
  }

  afterAll(async () => {
    await pool.end();
  });

  it("verifies schema indexes, exclusion constraint, and 14 seeded bookings across all statuses", async () => {
    const tx = getClient();

    const indexResult = await tx.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'bookings'
         AND tablename IN ('bookings', 'payments')`,
    );
    const indexNames = new Set(indexResult.rows.map((row) => row.indexname));
    expect(indexNames.has("bookings_room_dates_idx")).toBe(true);
    expect(indexNames.has("bookings_user_created_idx")).toBe(true);
    expect(indexNames.has("bookings_status_check_in_idx")).toBe(true);
    expect(indexNames.has("payments_booking_id_idx")).toBe(true);
    expect(indexNames.has("bookings_no_overlap_excl")).toBe(true);

    const seeded = await bookingModel.listAll(tx, { limit: 50 });
    expect(seeded.meta.total).toBeGreaterThanOrEqual(14);
    const statuses = new Set(seeded.items.map((item) => item.status));
    expect(statuses).toEqual(
      new Set(["pending", "confirmed", "checked_in", "checked_out", "cancelled"]),
    );

    for (const item of seeded.items) {
      expect(bookingSchema.safeParse(item).success).toBe(true);
    }
  });

  it("rejects overlapping bookings for the same room via GiST exclusion constraint", async () => {
    const tx = getClient();

    await bookingModel.create(tx, {
      userId: 1,
      guestName: "Alice",
      roomId: 101,
      roomNumber: "101",
      roomType: "Single",
      checkIn: "2027-06-10",
      checkOut: "2027-06-13",
      guests: 1,
      nights: 3,
      subtotal: 18000,
      taxAmount: 1800,
      totalPrice: 19800,
      status: "confirmed",
    });

    // Exact overlap -> 23P01
    await expectPgErrorCode(
      tx,
      "sp_exact_overlap",
      () =>
        bookingModel.create(tx, {
          userId: 2,
          guestName: "Bob",
          roomId: 101,
          roomNumber: "101",
          roomType: "Single",
          checkIn: "2027-06-10",
          checkOut: "2027-06-13",
          guests: 1,
          nights: 3,
          subtotal: 18000,
          taxAmount: 1800,
          totalPrice: 19800,
          status: "pending",
        }),
      "23P01",
    );

    // Partial tail overlap -> 23P01
    await expectPgErrorCode(
      tx,
      "sp_partial_overlap",
      () =>
        bookingModel.create(tx, {
          userId: 2,
          guestName: "Bob",
          roomId: 101,
          roomNumber: "101",
          roomType: "Single",
          checkIn: "2027-06-12",
          checkOut: "2027-06-15",
          guests: 1,
          nights: 3,
          subtotal: 18000,
          taxAmount: 1800,
          totalPrice: 19800,
          status: "checked_in",
        }),
      "23P01",
    );

    // Contained overlap -> 23P01
    await expectPgErrorCode(
      tx,
      "sp_contained_overlap",
      () =>
        bookingModel.create(tx, {
          userId: 3,
          guestName: "Cara",
          roomId: 101,
          roomNumber: "101",
          roomType: "Single",
          checkIn: "2027-06-11",
          checkOut: "2027-06-12",
          guests: 1,
          nights: 1,
          subtotal: 6000,
          taxAmount: 600,
          totalPrice: 6600,
          status: "pending",
        }),
      "23P01",
    );

    // Same dates on a different room are allowed.
    const otherRoom = await bookingModel.create(tx, {
      userId: 2,
      guestName: "Bob",
      roomId: 102,
      roomNumber: "102",
      roomType: "Single",
      checkIn: "2027-06-10",
      checkOut: "2027-06-13",
      guests: 1,
      nights: 3,
      subtotal: 22500,
      taxAmount: 2250,
      totalPrice: 24750,
      status: "confirmed",
    });
    expect(otherRoom.roomId).toBe(102);
  });

  it("allows adjacent dates where check_out equals the next check_in", async () => {
    const tx = getClient();

    const middle = await bookingModel.create(tx, {
      userId: 1,
      guestName: "Guest A",
      roomId: 201,
      roomNumber: "201",
      roomType: "Deluxe",
      checkIn: "2027-07-10",
      checkOut: "2027-07-12",
      guests: 2,
      nights: 2,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "confirmed",
    });

    const nextBooking = await bookingModel.create(tx, {
      userId: 2,
      guestName: "Guest B",
      roomId: 201,
      roomNumber: "201",
      roomType: "Deluxe",
      checkIn: "2027-07-12",
      checkOut: "2027-07-15",
      guests: 2,
      nights: 3,
      subtotal: 45000,
      taxAmount: 4500,
      totalPrice: 49500,
      status: "pending",
    });

    const prevBooking = await bookingModel.create(tx, {
      userId: 3,
      guestName: "Guest C",
      roomId: 201,
      roomNumber: "201",
      roomType: "Deluxe",
      checkIn: "2027-07-08",
      checkOut: "2027-07-10",
      guests: 2,
      nights: 2,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "checked_out",
    });

    expect(middle.checkOut).toBe("2027-07-12");
    expect(nextBooking.checkIn).toBe("2027-07-12");
    expect(prevBooking.checkOut).toBe("2027-07-10");
  });

  it("allows overlapping dates when the existing booking is cancelled", async () => {
    const tx = getClient();

    await bookingModel.create(tx, {
      userId: 1,
      guestName: "Cancelled First",
      roomId: 301,
      roomNumber: "301",
      roomType: "Suite",
      checkIn: "2027-08-01",
      checkOut: "2027-08-05",
      guests: 2,
      nights: 4,
      subtotal: 104000,
      taxAmount: 10400,
      totalPrice: 114400,
      status: "cancelled",
    });

    const activeOverlap = await bookingModel.create(tx, {
      userId: 2,
      guestName: "Active Second",
      roomId: 301,
      roomNumber: "301",
      roomType: "Suite",
      checkIn: "2027-08-02",
      checkOut: "2027-08-04",
      guests: 2,
      nights: 2,
      subtotal: 52000,
      taxAmount: 5200,
      totalPrice: 57200,
      status: "confirmed",
    });
    expect(activeOverlap.status).toBe("confirmed");

    // Cancelling activeOverlap frees those dates for another active booking.
    const cancelled = await bookingModel.updateStatus(tx, activeOverlap.id, "cancelled");
    expect(cancelled?.status).toBe("cancelled");

    const rebooked = await bookingModel.create(tx, {
      userId: 3,
      guestName: "Third Guest",
      roomId: 301,
      roomNumber: "301",
      roomType: "Suite",
      checkIn: "2027-08-01",
      checkOut: "2027-08-05",
      guests: 3,
      nights: 4,
      subtotal: 104000,
      taxAmount: 10400,
      totalPrice: 114400,
      status: "pending",
    });
    expect(rebooked.id).toBeGreaterThan(0);
  });

  it("enforces check_out > check_in, status checks, and unique (user_id, idempotency_key)", async () => {
    const tx = getClient();
    const key = crypto.randomUUID();

    await bookingModel.create(tx, {
      userId: 1,
      guestName: "Idem User",
      roomId: 401,
      roomNumber: "401",
      roomType: "Double",
      checkIn: "2027-09-01",
      checkOut: "2027-09-03",
      guests: 2,
      nights: 2,
      subtotal: 20000,
      taxAmount: 2000,
      totalPrice: 22000,
      idempotencyKey: key,
    });

    await expectPgErrorCode(
      tx,
      "sp_idem_unique",
      () =>
        bookingModel.create(tx, {
          userId: 1,
          guestName: "Idem User",
          roomId: 402,
          roomNumber: "402",
          roomType: "Double",
          checkIn: "2027-09-10",
          checkOut: "2027-09-12",
          guests: 2,
          nights: 2,
          subtotal: 20000,
          taxAmount: 2000,
          totalPrice: 22000,
          idempotencyKey: key,
        }),
      "23505",
    );

    await expectPgErrorCode(
      tx,
      "sp_bad_dates",
      () =>
        bookingModel.create(tx, {
          userId: 1,
          guestName: "Bad Dates",
          roomId: 403,
          roomNumber: "403",
          roomType: "Single",
          checkIn: "2027-09-05",
          checkOut: "2027-09-05",
          guests: 1,
          nights: 1,
          subtotal: 6000,
          taxAmount: 600,
          totalPrice: 6600,
        }),
      "23514",
    );

    await expectPgErrorCode(
      tx,
      "sp_bad_status",
      () =>
        tx.query(
          `INSERT INTO bookings.bookings (
             user_id, guest_name, room_id, room_number, room_type,
             check_in, check_out, guests, nights, subtotal, tax_amount, total_price, status
           ) VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8, $9, $10, $11, $12, $13)`,
          [
            1,
            "Bad Status",
            404,
            "404",
            "Single",
            "2027-09-06",
            "2027-09-08",
            1,
            2,
            12000,
            1200,
            13200,
            "unknown_status",
          ],
        ),
      "23514",
    );
  });

  it("supports bookingModel and paymentModel queries, availability check, and refund/cascade", async () => {
    const tx = getClient();
    const idemKey = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    const created = await bookingModel.create(tx, {
      userId: 777,
      guestName: "Zara Khan",
      roomId: 501,
      roomNumber: "501",
      roomType: "Family",
      checkIn: "2027-10-10",
      checkOut: "2027-10-13",
      guests: 4,
      nights: 3,
      subtotal: 60000,
      taxAmount: 6000,
      totalPrice: 66000,
      status: "pending",
      expiresAt,
      idempotencyKey: idemKey,
    });

    const payment = await paymentModel.create(tx, {
      bookingId: created.id,
      amount: created.totalPrice,
      status: "pending",
    });
    expect(paymentSchema.safeParse(payment).success).toBe(true);
    expect(await paymentModel.findById(tx, payment.id)).toEqual(payment);
    expect(await paymentModel.findByBookingId(tx, created.id)).toEqual(payment);

    const paid = await paymentModel.updateStatus(tx, payment.id, "paid", "demo_ref_123");
    expect(paid?.status).toBe("paid");
    expect(paid?.providerRef).toBe("demo_ref_123");

    const confirmed = await bookingModel.updateStatusIfCurrent(
      tx,
      created.id,
      ["pending"],
      "confirmed",
      { clearExpiresAt: true },
    );
    expect(confirmed?.status).toBe("confirmed");
    expect(confirmed?.expiresAt).toBeNull();
    expect(confirmed?.payment).toEqual({ id: payment.id, status: "paid" });

    expect(await bookingModel.findByIdempotencyKey(tx, 777, idemKey)).toEqual(confirmed);

    const userList = await bookingModel.listByUser(tx, 777, { statuses: ["confirmed"] });
    expect(userList.items).toHaveLength(1);
    expect(userList.meta.total).toBe(1);

    const staffSearch = await bookingModel.listAll(tx, {
      q: `BK-${created.id}`,
      from: "2027-10-01",
      to: "2027-10-31",
    });
    expect(staffSearch.items.map((item) => item.id)).toEqual([created.id]);

    const unavailable = await bookingModel.findUnavailableRoomIds(tx, "2027-10-11", "2027-10-12");
    expect(unavailable).toContain(501);
    const adjacentFree = await bookingModel.findUnavailableRoomIds(tx, "2027-10-13", "2027-10-15");
    expect(adjacentFree).not.toContain(501);

    const refunded = await paymentModel.markRefundedByBookingId(tx, created.id);
    expect(refunded?.status).toBe("refunded");
    expect(await paymentModel.listByBookingId(tx, created.id)).toHaveLength(1);

    await tx.query("DELETE FROM bookings.bookings WHERE id = $1", [created.id]);
    expect(await paymentModel.findById(tx, payment.id)).toBeNull();
  });

  it("inserts a sentinel booking in a transaction that rolls back", async () => {
    const tx = getClient();
    await bookingModel.create(tx, {
      userId: 888,
      guestName: "Rollback Sentinel",
      roomId: 601,
      roomNumber: "601",
      roomType: "Single",
      checkIn: "2027-11-01",
      checkOut: "2027-11-02",
      guests: 1,
      nights: 1,
      subtotal: 6000,
      taxAmount: 600,
      totalPrice: 6600,
    });
    expect((await bookingModel.listByUser(tx, 888)).meta.total).toBe(1);
  });

  it("confirms sentinel booking from previous test was rolled back", async () => {
    const tx = getClient();
    expect((await bookingModel.listByUser(tx, 888)).meta.total).toBe(0);
  });
});
