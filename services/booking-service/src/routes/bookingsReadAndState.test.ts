import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool } from "@hotel/service-kit";
import {
  bookingSchema,
  ERROR_CODE,
  paginationMetaSchema,
  type Booking,
  type Role,
} from "@hotel/shared";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { bookingModel } from "../models/bookingModel";
import { paymentModel } from "../models/paymentModel";

const TEST_ACCESS_SECRET = "booking-read-state-test-secret-123";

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

  throw new Error("DATABASE_URL is required to run booking-service read/state tests");
}

function signTestAccessJwt(
  options: {
    id?: number;
    role?: Role;
    name?: string;
    email?: string;
    expiresInSeconds?: number;
  } = {},
): string {
  const role = options.role ?? "guest";
  const id = options.id ?? 96001;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + (options.expiresInSeconds ?? 900);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id,
      role,
      name: options.name ?? `${role}-${id}`,
      email: options.email ?? `${role}-${id}@example.com`,
      iat: nowSec,
      exp,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

describe("Booking read and state-change endpoints", () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "bookings");
    const logger = createLogger("booking-read-state-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 96000 AND 96999");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 96000 AND 96999");
    await pool.end();
  });

  it("GET /bookings/my filters by status (single and comma-separated), sorts newest first, joins payment, and checks auth/role/validation", async () => {
    const guest1Token = signTestAccessJwt({ id: 96001, role: "guest", name: "Guest One" });
    const staffToken = signTestAccessJwt({ id: 96010, role: "staff" });
    const adminToken = signTestAccessJwt({ id: 96011, role: "admin" });

    // Unauthenticated -> 401
    expect((await request(app).get("/api/v1/bookings/my")).status).toBe(401);

    // Staff & Admin -> 403
    for (const token of [staffToken, adminToken]) {
      const forbiddenRes = await request(app)
        .get("/api/v1/bookings/my")
        .set("Cookie", `access_token=${token}`);
      expect(forbiddenRes.status).toBe(403);
      expect(forbiddenRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    }

    const b1 = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Guest One",
      roomId: 9101,
      roomNumber: "9101",
      roomType: "Single",
      checkIn: "2028-01-01",
      checkOut: "2028-01-03",
      guests: 1,
      nights: 2,
      subtotal: 12000,
      taxAmount: 1200,
      totalPrice: 13200,
      status: "pending",
    });
    const b2 = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Guest One",
      roomId: 9102,
      roomNumber: "9102",
      roomType: "Double",
      checkIn: "2028-01-04",
      checkOut: "2028-01-06",
      guests: 2,
      nights: 2,
      subtotal: 20000,
      taxAmount: 2000,
      totalPrice: 22000,
      status: "confirmed",
    });
    const p2 = await paymentModel.create(pool, {
      bookingId: b2.id,
      amount: b2.totalPrice,
      status: "paid",
      providerRef: "ref_b2",
    });
    const b3 = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Guest One",
      roomId: 9103,
      roomNumber: "9103",
      roomType: "Deluxe",
      checkIn: "2028-01-07",
      checkOut: "2028-01-09",
      guests: 2,
      nights: 2,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "cancelled",
    });
    // Another user's booking must never leak into Guest One's list.
    await bookingModel.create(pool, {
      userId: 96002,
      guestName: "Guest Two",
      roomId: 9104,
      roomNumber: "9104",
      roomType: "Suite",
      checkIn: "2028-01-10",
      checkOut: "2028-01-12",
      guests: 2,
      nights: 2,
      subtotal: 52000,
      taxAmount: 5200,
      totalPrice: 57200,
      status: "confirmed",
    });

    // Ensure distinct created_at timestamps so newest-first order is deterministic.
    await pool.query(
      "UPDATE bookings.bookings SET created_at = NOW() - INTERVAL '3 minutes' WHERE id = $1",
      [b1.id],
    );
    await pool.query(
      "UPDATE bookings.bookings SET created_at = NOW() - INTERVAL '2 minutes' WHERE id = $1",
      [b2.id],
    );
    await pool.query(
      "UPDATE bookings.bookings SET created_at = NOW() - INTERVAL '1 minute' WHERE id = $1",
      [b3.id],
    );

    // Page 1, limit 2 -> [b3, b2]
    const page1Res = await request(app)
      .get("/api/v1/bookings/my?page=1&limit=2")
      .set("Cookie", `access_token=${guest1Token}`);
    expect(page1Res.status).toBe(200);
    expect(paginationMetaSchema.safeParse(page1Res.body.meta).success).toBe(true);
    expect(page1Res.body.meta).toEqual({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
    });
    const page1Items = page1Res.body.data as Booking[];
    expect(page1Items.map((item) => item.id)).toEqual([b3.id, b2.id]);
    expect(page1Items[0]?.payment).toBeNull();
    expect(page1Items[1]?.payment).toEqual({ id: p2.id, status: "paid" });
    for (const item of page1Items) {
      expect(bookingSchema.safeParse(item).success).toBe(true);
    }

    // Single status filter
    const singleStatusRes = await request(app)
      .get("/api/v1/bookings/my?status=confirmed")
      .set("Cookie", `access_token=${guest1Token}`);
    expect(singleStatusRes.status).toBe(200);
    expect((singleStatusRes.body.data as Booking[]).map((item) => item.id)).toEqual([b2.id]);

    // Comma-separated status filter
    const multiStatusRes = await request(app)
      .get("/api/v1/bookings/my?status=pending,confirmed")
      .set("Cookie", `access_token=${guest1Token}`);
    expect(multiStatusRes.status).toBe(200);
    expect((multiStatusRes.body.data as Booking[]).map((item) => item.id)).toEqual([b2.id, b1.id]);

    // Bad status / limit > 50 -> 422
    const badStatusRes = await request(app)
      .get("/api/v1/bookings/my?status=bogus")
      .set("Cookie", `access_token=${guest1Token}`);
    expect(badStatusRes.status).toBe(422);
    expect(badStatusRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("GET /bookings/:id allows owner, staff, and admin; rejects another guest (403), unauthenticated (401), and missing (404)", async () => {
    const ownerToken = signTestAccessJwt({ id: 96001, role: "guest" });
    const otherGuestToken = signTestAccessJwt({ id: 96002, role: "guest" });
    const staffToken = signTestAccessJwt({ id: 96010, role: "staff" });
    const adminToken = signTestAccessJwt({ id: 96011, role: "admin" });

    const booking = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Owner Guest",
      roomId: 9105,
      roomNumber: "9105",
      roomType: "Deluxe",
      checkIn: "2028-02-01",
      checkOut: "2028-02-04",
      guests: 2,
      nights: 3,
      subtotal: 45000,
      taxAmount: 4500,
      totalPrice: 49500,
      status: "confirmed",
    });
    const payment = await paymentModel.create(pool, {
      bookingId: booking.id,
      amount: booking.totalPrice,
      status: "paid",
      providerRef: "ref_get_1",
    });

    // Unauthenticated -> 401
    expect((await request(app).get(`/api/v1/bookings/${booking.id}`)).status).toBe(401);

    // Owner, staff, admin -> 200 with joined payment
    for (const token of [ownerToken, staffToken, adminToken]) {
      const res = await request(app)
        .get(`/api/v1/bookings/${booking.id}`)
        .set("Cookie", `access_token=${token}`);
      expect(res.status).toBe(200);
      expect(bookingSchema.safeParse(res.body.data).success).toBe(true);
      expect(res.body.data.id).toBe(booking.id);
      expect(res.body.data.payment).toEqual({ id: payment.id, status: "paid" });
    }

    // Another guest -> 403 FORBIDDEN
    const otherRes = await request(app)
      .get(`/api/v1/bookings/${booking.id}`)
      .set("Cookie", `access_token=${otherGuestToken}`);
    expect(otherRes.status).toBe(403);
    expect(otherRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    // Not found -> 404 NOT_FOUND
    const notFoundRes = await request(app)
      .get("/api/v1/bookings/999999999")
      .set("Cookie", `access_token=${ownerToken}`);
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    // Invalid id param -> 422
    const badParamRes = await request(app)
      .get("/api/v1/bookings/not-an-id")
      .set("Cookie", `access_token=${ownerToken}`);
    expect(badParamRes.status).toBe(422);
    expect(badParamRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("PATCH /bookings/:id/cancel uses SELECT FOR UPDATE, refunds paid payments, allows owner/staff/admin, and rejects invalid states/roles", async () => {
    const ownerToken = signTestAccessJwt({ id: 96001, role: "guest" });
    const otherGuestToken = signTestAccessJwt({ id: 96002, role: "guest" });
    const staffToken = signTestAccessJwt({ id: 96010, role: "staff" });
    const adminToken = signTestAccessJwt({ id: 96011, role: "admin" });

    // 1. Confirmed booking with paid payment -> cancelled + payment refunded
    const confirmedBooking = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Cancel Paid",
      roomId: 9106,
      roomNumber: "9106",
      roomType: "Suite",
      checkIn: "2028-03-01",
      checkOut: "2028-03-03",
      guests: 2,
      nights: 2,
      subtotal: 52000,
      taxAmount: 5200,
      totalPrice: 57200,
      status: "confirmed",
    });
    const paidPayment = await paymentModel.create(pool, {
      bookingId: confirmedBooking.id,
      amount: confirmedBooking.totalPrice,
      status: "paid",
      providerRef: "paid_cancel_ref",
    });

    // Unauthenticated -> 401
    expect(
      (await request(app).patch(`/api/v1/bookings/${confirmedBooking.id}/cancel`)).status,
    ).toBe(401);

    // Another guest -> 403
    const otherCancelRes = await request(app)
      .patch(`/api/v1/bookings/${confirmedBooking.id}/cancel`)
      .set("Cookie", `access_token=${otherGuestToken}`);
    expect(otherCancelRes.status).toBe(403);
    expect(otherCancelRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const forUpdateSpy = jest.spyOn(bookingModel, "findByIdForUpdate");
    const cancelRes = await request(app)
      .patch(`/api/v1/bookings/${confirmedBooking.id}/cancel`)
      .set("Cookie", `access_token=${ownerToken}`);

    expect(cancelRes.status).toBe(200);
    expect(forUpdateSpy).toHaveBeenCalledWith(expect.anything(), confirmedBooking.id);
    expect(cancelRes.body.data.status).toBe("cancelled");
    expect(cancelRes.body.data.expiresAt).toBeNull();
    expect(cancelRes.body.data.payment).toEqual({ id: paidPayment.id, status: "refunded" });
    expect((await paymentModel.findById(pool, paidPayment.id))?.status).toBe("refunded");

    // Cancelling already cancelled booking -> 409 INVALID_STATE
    const repeatCancelRes = await request(app)
      .patch(`/api/v1/bookings/${confirmedBooking.id}/cancel`)
      .set("Cookie", `access_token=${ownerToken}`);
    expect(repeatCancelRes.status).toBe(409);
    expect(repeatCancelRes.body.error.code).toBe(ERROR_CODE.INVALID_STATE);

    // 2. Pending booking with pending payment -> cancelled, payment stays pending
    const pendingByStaff = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Cancel Pending",
      roomId: 9107,
      roomNumber: "9107",
      roomType: "Single",
      checkIn: "2028-03-05",
      checkOut: "2028-03-07",
      guests: 1,
      nights: 2,
      subtotal: 12000,
      taxAmount: 1200,
      totalPrice: 13200,
      status: "pending",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    const pendingPayment = await paymentModel.create(pool, {
      bookingId: pendingByStaff.id,
      amount: pendingByStaff.totalPrice,
      status: "pending",
    });

    const staffCancelRes = await request(app)
      .patch(`/api/v1/bookings/${pendingByStaff.id}/cancel`)
      .set("Cookie", `access_token=${staffToken}`);
    expect(staffCancelRes.status).toBe(200);
    expect(staffCancelRes.body.data.status).toBe("cancelled");
    expect(staffCancelRes.body.data.expiresAt).toBeNull();
    expect(staffCancelRes.body.data.payment).toEqual({ id: pendingPayment.id, status: "pending" });

    // 3. Concurrent cancel race via Promise.all -> exactly one 200 and one 409 INVALID_STATE
    const raceBooking = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Concurrent Cancel",
      roomId: 9108,
      roomNumber: "9108",
      roomType: "Double",
      checkIn: "2028-03-10",
      checkOut: "2028-03-12",
      guests: 2,
      nights: 2,
      subtotal: 20000,
      taxAmount: 2000,
      totalPrice: 22000,
      status: "confirmed",
    });
    const [raceA, raceB] = await Promise.all([
      request(app)
        .patch(`/api/v1/bookings/${raceBooking.id}/cancel`)
        .set("Cookie", `access_token=${ownerToken}`),
      request(app)
        .patch(`/api/v1/bookings/${raceBooking.id}/cancel`)
        .set("Cookie", `access_token=${adminToken}`),
    ]);
    expect([raceA.status, raceB.status].sort((a, b) => a - b)).toEqual([200, 409]);

    // 4. Checked-in booking cannot be cancelled -> 409 INVALID_STATE
    const checkedInBooking = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Already Checked In",
      roomId: 9109,
      roomNumber: "9109",
      roomType: "Double",
      checkIn: "2028-03-15",
      checkOut: "2028-03-17",
      guests: 2,
      nights: 2,
      subtotal: 20000,
      taxAmount: 2000,
      totalPrice: 22000,
      status: "checked_in",
    });
    const checkedInCancelRes = await request(app)
      .patch(`/api/v1/bookings/${checkedInBooking.id}/cancel`)
      .set("Cookie", `access_token=${adminToken}`);
    expect(checkedInCancelRes.status).toBe(409);
    expect(checkedInCancelRes.body.error.code).toBe(ERROR_CODE.INVALID_STATE);

    // 5. Missing booking -> 404
    const missingRes = await request(app)
      .patch("/api/v1/bookings/999999999/cancel")
      .set("Cookie", `access_token=${ownerToken}`);
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);
  });

  it("GET /bookings allows staff and admin with status, from, to, q (BK-<id> and guest name ILIKE), and pagination meta", async () => {
    const guestToken = signTestAccessJwt({ id: 96001, role: "guest" });
    const staffToken = signTestAccessJwt({ id: 96010, role: "staff" });
    const adminToken = signTestAccessJwt({ id: 96011, role: "admin" });

    // Unauthenticated -> 401, Guest -> 403
    expect((await request(app).get("/api/v1/bookings")).status).toBe(401);
    const guestForbiddenRes = await request(app)
      .get("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`);
    expect(guestForbiddenRes.status).toBe(403);
    expect(guestForbiddenRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const s1 = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Zainab Searchable",
      roomId: 9110,
      roomNumber: "9110",
      roomType: "Deluxe",
      checkIn: "2028-04-02",
      checkOut: "2028-04-04",
      guests: 2,
      nights: 2,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "confirmed",
    });
    const s2 = await bookingModel.create(pool, {
      userId: 96002,
      guestName: "Zainab Two",
      roomId: 9111,
      roomNumber: "9111",
      roomType: "Suite",
      checkIn: "2028-04-10",
      checkOut: "2028-04-12",
      guests: 3,
      nights: 2,
      subtotal: 52000,
      taxAmount: 5200,
      totalPrice: 57200,
      status: "checked_in",
    });
    const s3 = await bookingModel.create(pool, {
      userId: 96003,
      guestName: "Omar Other",
      roomId: 9112,
      roomNumber: "9112",
      roomType: "Single",
      checkIn: "2028-04-20",
      checkOut: "2028-04-22",
      guests: 1,
      nights: 2,
      subtotal: 12000,
      taxAmount: 1200,
      totalPrice: 13200,
      status: "confirmed",
    });

    // Staff list with q by guest name ILIKE + pagination
    const nameSearchRes = await request(app)
      .get("/api/v1/bookings?q=zainab&page=1&limit=1")
      .set("Cookie", `access_token=${staffToken}`);
    expect(nameSearchRes.status).toBe(200);
    expect(nameSearchRes.body.data).toHaveLength(1);
    expect(nameSearchRes.body.meta).toEqual({
      page: 1,
      limit: 1,
      total: 2,
      totalPages: 2,
    });

    // Admin search by BK-<id> reference (case-insensitive)
    const refSearchRes = await request(app)
      .get(`/api/v1/bookings?q=bk-${s3.id}`)
      .set("Cookie", `access_token=${adminToken}`);
    expect(refSearchRes.status).toBe(200);
    expect((refSearchRes.body.data as Booking[]).map((b) => b.id)).toEqual([s3.id]);

    // Status + from/to date range filter
    const rangeFilterRes = await request(app)
      .get("/api/v1/bookings?status=confirmed,checked_in&from=2028-04-01&to=2028-04-15")
      .set("Cookie", `access_token=${staffToken}`);
    expect(rangeFilterRes.status).toBe(200);
    const rangeIds = (rangeFilterRes.body.data as Booking[]).map((b) => b.id);
    expect(rangeIds).toContain(s1.id);
    expect(rangeIds).toContain(s2.id);
    expect(rangeIds).not.toContain(s3.id);

    // Bad query (to < from) -> 422
    const badRangeRes = await request(app)
      .get("/api/v1/bookings?from=2028-04-20&to=2028-04-10")
      .set("Cookie", `access_token=${adminToken}`);
    expect(badRangeRes.status).toBe(422);
    expect(badRangeRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("PATCH /bookings/:id/status transitions confirmed->checked_in->checked_out for staff/admin using SELECT FOR UPDATE and enforces 401/403/404/409/422", async () => {
    const guestToken = signTestAccessJwt({ id: 96001, role: "guest" });
    const staffToken = signTestAccessJwt({ id: 96010, role: "staff" });
    const adminToken = signTestAccessJwt({ id: 96011, role: "admin" });

    const booking = await bookingModel.create(pool, {
      userId: 96001,
      guestName: "Status Flow",
      roomId: 9113,
      roomNumber: "9113",
      roomType: "Deluxe",
      checkIn: "2028-05-01",
      checkOut: "2028-05-03",
      guests: 2,
      nights: 2,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "confirmed",
    });
    const payment = await paymentModel.create(pool, {
      bookingId: booking.id,
      amount: booking.totalPrice,
      status: "paid",
      providerRef: "status_ref",
    });

    // Unauthenticated -> 401
    expect(
      (
        await request(app)
          .patch(`/api/v1/bookings/${booking.id}/status`)
          .send({ status: "checked_in" })
      ).status,
    ).toBe(401);

    // Guest -> 403
    const guestForbiddenRes = await request(app)
      .patch(`/api/v1/bookings/${booking.id}/status`)
      .set("Cookie", `access_token=${guestToken}`)
      .send({ status: "checked_in" });
    expect(guestForbiddenRes.status).toBe(403);
    expect(guestForbiddenRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    // confirmed -> checked_out directly -> 409 INVALID_STATE
    const skipCheckInRes = await request(app)
      .patch(`/api/v1/bookings/${booking.id}/status`)
      .set("Cookie", `access_token=${staffToken}`)
      .send({ status: "checked_out" });
    expect(skipCheckInRes.status).toBe(409);
    expect(skipCheckInRes.body.error.code).toBe(ERROR_CODE.INVALID_STATE);

    // confirmed -> checked_in (staff) -> 200
    const forUpdateSpy = jest.spyOn(bookingModel, "findByIdForUpdate");
    const checkInRes = await request(app)
      .patch(`/api/v1/bookings/${booking.id}/status`)
      .set("Cookie", `access_token=${staffToken}`)
      .send({ status: "checked_in" });
    expect(checkInRes.status).toBe(200);
    expect(forUpdateSpy).toHaveBeenCalledWith(expect.anything(), booking.id);
    expect(checkInRes.body.data.status).toBe("checked_in");
    expect(checkInRes.body.data.payment).toEqual({ id: payment.id, status: "paid" });

    // checked_in -> checked_out (admin) -> 200
    const checkOutRes = await request(app)
      .patch(`/api/v1/bookings/${booking.id}/status`)
      .set("Cookie", `access_token=${adminToken}`)
      .send({ status: "checked_out" });
    expect(checkOutRes.status).toBe(200);
    expect(checkOutRes.body.data.status).toBe("checked_out");

    // checked_out -> checked_in -> 409 INVALID_STATE
    const afterCheckoutRes = await request(app)
      .patch(`/api/v1/bookings/${booking.id}/status`)
      .set("Cookie", `access_token=${adminToken}`)
      .send({ status: "checked_in" });
    expect(afterCheckoutRes.status).toBe(409);
    expect(afterCheckoutRes.body.error.code).toBe(ERROR_CODE.INVALID_STATE);

    // Missing booking -> 404
    const missingRes = await request(app)
      .patch("/api/v1/bookings/999999999/status")
      .set("Cookie", `access_token=${staffToken}`)
      .send({ status: "checked_in" });
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    // Invalid body -> 422
    const badBodyRes = await request(app)
      .patch(`/api/v1/bookings/${booking.id}/status`)
      .set("Cookie", `access_token=${staffToken}`)
      .send({ status: "cancelled" });
    expect(badBodyRes.status).toBe(422);
    expect(badBodyRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });
});
