import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool, type Logger } from "@hotel/service-kit";
import { ERROR_CODE, type Role } from "@hotel/shared";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { bookingModel } from "../models/bookingModel";
import { paymentModel } from "../models/paymentModel";
import { onBookingCancelled, onBookingConfirmed } from "../services/bookingHooks";
import { signWebhookPayload } from "../services/webhookSignature";

const TEST_ACCESS_SECRET = "booking-payment-test-access-secret-123";
const TEST_WEBHOOK_SECRET = "booking-payment-test-webhook-secret-456";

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

  throw new Error("DATABASE_URL is required to run booking-service payment tests");
}

function signTestAccessJwt(options: { id?: number; role?: Role; name?: string } = {}): string {
  const role = options.role ?? "guest";
  const id = options.id ?? 97001;
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id,
      role,
      name: options.name ?? `${role}-${id}`,
      email: `${role}-${id}@example.com`,
      iat: nowSec,
      exp: nowSec + 900,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function signRawJson(
  payload: unknown,
  secret = TEST_WEBHOOK_SECRET,
): {
  raw: string;
  signature: string;
} {
  const raw = JSON.stringify(payload);
  const signature = signWebhookPayload(Buffer.from(raw, "utf8"), secret);
  return { raw, signature };
}

describe("Payment start, signed webhook, and dev simulate endpoints", () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;
  let confirmedHookSpy: jest.Mock;
  let cancelledHookSpy: jest.Mock;
  let warnSpy: jest.Mock;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "bookings");
    warnSpy = jest.fn();
    const logger = {
      info: jest.fn(),
      warn: warnSpy,
      error: jest.fn(),
      debug: jest.fn(),
    } as unknown as Logger;

    confirmedHookSpy = jest.fn();
    cancelledHookSpy = jest.fn();

    app = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      paymentWebhookSecret: TEST_WEBHOOK_SECRET,
      isProduction: false,
      hooks: {
        onBookingConfirmed: confirmedHookSpy,
        onBookingCancelled: cancelledHookSpy,
      },
    });
  });

  beforeEach(() => {
    confirmedHookSpy.mockClear();
    cancelledHookSpy.mockClear();
    warnSpy.mockClear();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 97000 AND 97999");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 97000 AND 97999");
    await pool.end();
  });

  it("POST /bookings/:id/pay creates and reuses pending payment for owner and rejects 401/403/404/409", async () => {
    const ownerToken = signTestAccessJwt({ id: 97001, role: "guest" });
    const otherGuestToken = signTestAccessJwt({ id: 97002, role: "guest" });
    const adminToken = signTestAccessJwt({ id: 97010, role: "admin" });

    const pendingBooking = await bookingModel.create(pool, {
      userId: 97001,
      guestName: "Pay Guest",
      roomId: 9201,
      roomNumber: "9201",
      roomType: "Deluxe",
      checkIn: "2028-06-01",
      checkOut: "2028-06-03",
      guests: 2,
      nights: 2,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "pending",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });

    // Unauthenticated -> 401
    expect((await request(app).post(`/api/v1/bookings/${pendingBooking.id}/pay`)).status).toBe(401);

    // Invalid booking ID -> 422
    const invalidIdRes = await request(app)
      .post("/api/v1/bookings/not-a-number/pay")
      .set("Cookie", `access_token=${ownerToken}`);
    expect(invalidIdRes.status).toBe(422);
    expect(invalidIdRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    // Non-owner guest and non-owner admin -> 403
    for (const token of [otherGuestToken, adminToken]) {
      const forbiddenRes = await request(app)
        .post(`/api/v1/bookings/${pendingBooking.id}/pay`)
        .set("Cookie", `access_token=${token}`);
      expect(forbiddenRes.status).toBe(403);
      expect(forbiddenRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    }

    // Missing booking -> 404
    const missingRes = await request(app)
      .post("/api/v1/bookings/999999999/pay")
      .set("Cookie", `access_token=${ownerToken}`);
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    // Owner starts payment -> 200 creates pending payment
    const pay1Res = await request(app)
      .post(`/api/v1/bookings/${pendingBooking.id}/pay`)
      .set("Cookie", `access_token=${ownerToken}`);
    expect(pay1Res.status).toBe(200);
    expect(pay1Res.body).toEqual({
      success: true,
      data: {
        paymentId: expect.any(Number),
        amount: 33000,
        status: "pending",
      },
    });

    // Calling /pay again reuses the same pending payment ID
    const pay2Res = await request(app)
      .post(`/api/v1/bookings/${pendingBooking.id}/pay`)
      .set("Cookie", `access_token=${ownerToken}`);
    expect(pay2Res.status).toBe(200);
    expect(pay2Res.body.data.paymentId).toBe(pay1Res.body.data.paymentId);

    // Non-pending booking (confirmed) -> 409 INVALID_STATE
    await bookingModel.updateStatus(pool, pendingBooking.id, "confirmed", { clearExpiresAt: true });
    const confirmedPayRes = await request(app)
      .post(`/api/v1/bookings/${pendingBooking.id}/pay`)
      .set("Cookie", `access_token=${ownerToken}`);
    expect(confirmedPayRes.status).toBe(409);
    expect(confirmedPayRes.body.error.code).toBe(ERROR_CODE.INVALID_STATE);

    // Expired pending booking -> 409 INVALID_STATE
    const expiredBooking = await bookingModel.create(pool, {
      userId: 97001,
      guestName: "Expired Pay Guest",
      roomId: 9202,
      roomNumber: "9202",
      roomType: "Single",
      checkIn: "2028-06-05",
      checkOut: "2028-06-07",
      guests: 1,
      nights: 2,
      subtotal: 12000,
      taxAmount: 1200,
      totalPrice: 13200,
      status: "pending",
      expiresAt: new Date(Date.now() - 60 * 1000),
    });
    const expiredPayRes = await request(app)
      .post(`/api/v1/bookings/${expiredBooking.id}/pay`)
      .set("Cookie", `access_token=${ownerToken}`);
    expect(expiredPayRes.status).toBe(409);
    expect(expiredPayRes.body.error.code).toBe(ERROR_CODE.INVALID_STATE);
  });

  it("POST /bookings/webhooks/payment verifies raw HMAC signature, confirms on paid, handles failed, and treats replays as 200 no-ops", async () => {
    const booking = await bookingModel.create(pool, {
      userId: 97001,
      guestName: "Webhook Guest",
      roomId: 9203,
      roomNumber: "9203",
      roomType: "Suite",
      checkIn: "2028-07-01",
      checkOut: "2028-07-03",
      guests: 2,
      nights: 2,
      subtotal: 52000,
      taxAmount: 5200,
      totalPrice: 57200,
      status: "pending",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    const payment = await paymentModel.create(pool, {
      bookingId: booking.id,
      amount: booking.totalPrice,
      status: "pending",
    });

    const paidPayload = {
      paymentId: payment.id,
      bookingId: booking.id,
      status: "paid",
      providerRef: "gw_paid_001",
    };

    // Missing signature -> 401 INVALID_SIGNATURE
    const noSigRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .send(JSON.stringify(paidPayload));
    expect(noSigRes.status).toBe(401);
    expect(noSigRes.body.error.code).toBe(ERROR_CODE.INVALID_SIGNATURE);

    // Wrong signature -> 401 INVALID_SIGNATURE
    const badSigRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", "0".repeat(64))
      .send(JSON.stringify(paidPayload));
    expect(badSigRes.status).toBe(401);
    expect(badSigRes.body.error.code).toBe(ERROR_CODE.INVALID_SIGNATURE);

    // Raw body whitespace tamper -> signature mismatch -> 401 INVALID_SIGNATURE
    const { raw, signature } = signRawJson(paidPayload);
    const tamperedRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", signature)
      .send(` ${raw} `);
    expect(tamperedRes.status).toBe(401);
    expect(tamperedRes.body.error.code).toBe(ERROR_CODE.INVALID_SIGNATURE);

    // Valid signature -> 200, payment paid, booking confirmed, hook called once
    const paidRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", signature)
      .send(raw);
    expect(paidRes.status).toBe(200);
    expect(paidRes.body).toEqual({ success: true, data: { received: true } });

    const confirmedBooking = await bookingModel.findById(pool, booking.id);
    expect(confirmedBooking?.status).toBe("confirmed");
    expect(confirmedBooking?.expiresAt).toBeNull();
    expect(confirmedBooking?.payment).toEqual({ id: payment.id, status: "paid" });
    expect((await paymentModel.findById(pool, payment.id))?.providerRef).toBe("gw_paid_001");
    expect(confirmedHookSpy).toHaveBeenCalledTimes(1);
    expect(confirmedHookSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: booking.id, status: "confirmed" }),
      { guestEmail: null },
    );

    // Repeated paid event -> 200 no-op, hook NOT called again
    const replayRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", signature)
      .send(raw);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body).toEqual({ success: true, data: { received: true } });
    expect(confirmedHookSpy).toHaveBeenCalledTimes(1);

    // Failed webhook flow on another booking -> payment failed, booking stays pending, replay is no-op
    const booking2 = await bookingModel.create(pool, {
      userId: 97001,
      guestName: "Failed Guest",
      roomId: 9204,
      roomNumber: "9204",
      roomType: "Double",
      checkIn: "2028-07-05",
      checkOut: "2028-07-07",
      guests: 2,
      nights: 2,
      subtotal: 20000,
      taxAmount: 2000,
      totalPrice: 22000,
      status: "pending",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    const failedPayment = await paymentModel.create(pool, {
      bookingId: booking2.id,
      amount: booking2.totalPrice,
      status: "pending",
    });

    const failedSigned = signRawJson({
      paymentId: failedPayment.id,
      bookingId: booking2.id,
      status: "failed",
      providerRef: "gw_fail_001",
    });
    const failedRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", failedSigned.signature)
      .send(failedSigned.raw);
    expect(failedRes.status).toBe(200);

    const afterFail = await bookingModel.findById(pool, booking2.id);
    expect(afterFail?.status).toBe("pending");
    expect(afterFail?.payment).toEqual({ id: failedPayment.id, status: "failed" });

    // Owner can start a new payment after failure
    const ownerToken = signTestAccessJwt({ id: 97001, role: "guest" });
    const retryPayRes = await request(app)
      .post(`/api/v1/bookings/${booking2.id}/pay`)
      .set("Cookie", `access_token=${ownerToken}`);
    expect(retryPayRes.status).toBe(200);
    expect(retryPayRes.body.data.paymentId).not.toBe(failedPayment.id);

    // Invalid schema payload with valid signature -> 422 VALIDATION_ERROR
    const badSchemaSigned = signRawJson({
      paymentId: "abc",
      bookingId: 1,
      status: "paid",
      providerRef: "",
    });
    const badSchemaRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", badSchemaSigned.signature)
      .send(badSchemaSigned.raw);
    expect(badSchemaRes.status).toBe(422);
    expect(badSchemaRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("marks late paid webhook as refunded and logs when booking was cancelled or expired", async () => {
    const ownerToken = signTestAccessJwt({ id: 97001, role: "guest" });

    // Case 1: Cancelled before paid webhook arrives
    const bookingCancelled = await bookingModel.create(pool, {
      userId: 97001,
      guestName: "Cancel Before Webhook",
      roomId: 9205,
      roomNumber: "9205",
      roomType: "Single",
      checkIn: "2028-08-01",
      checkOut: "2028-08-03",
      guests: 1,
      nights: 2,
      subtotal: 12000,
      taxAmount: 1200,
      totalPrice: 13200,
      status: "pending",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    const payRes = await request(app)
      .post(`/api/v1/bookings/${bookingCancelled.id}/pay`)
      .set("Cookie", `access_token=${ownerToken}`);
    const paymentId = payRes.body.data.paymentId as number;

    const cancelRes = await request(app)
      .patch(`/api/v1/bookings/${bookingCancelled.id}/cancel`)
      .set("Cookie", `access_token=${ownerToken}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelledHookSpy).toHaveBeenCalledTimes(1);

    const lateSigned = signRawJson({
      paymentId,
      bookingId: bookingCancelled.id,
      status: "paid",
      providerRef: "gw_late_cancel",
    });
    const lateRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", lateSigned.signature)
      .send(lateSigned.raw);
    expect(lateRes.status).toBe(200);

    const updatedCancelled = await bookingModel.findById(pool, bookingCancelled.id);
    expect(updatedCancelled?.status).toBe("cancelled");
    expect(updatedCancelled?.payment).toEqual({ id: paymentId, status: "refunded" });
    expect(confirmedHookSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();

    // Replay of same paid event after refund -> 200 no-op
    const replayRefundRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", lateSigned.signature)
      .send(lateSigned.raw);
    expect(replayRefundRes.status).toBe(200);
    expect((await paymentModel.findById(pool, paymentId))?.status).toBe("refunded");

    // Case 2: Expired pending booking before paid webhook arrives
    const bookingExpired = await bookingModel.create(pool, {
      userId: 97001,
      guestName: "Expired Before Webhook",
      roomId: 9206,
      roomNumber: "9206",
      roomType: "Double",
      checkIn: "2028-08-05",
      checkOut: "2028-08-07",
      guests: 2,
      nights: 2,
      subtotal: 20000,
      taxAmount: 2000,
      totalPrice: 22000,
      status: "pending",
      expiresAt: new Date(Date.now() - 30 * 1000),
    });
    const expiredPayment = await paymentModel.create(pool, {
      bookingId: bookingExpired.id,
      amount: bookingExpired.totalPrice,
      status: "pending",
    });

    const expiredSigned = signRawJson({
      paymentId: expiredPayment.id,
      bookingId: bookingExpired.id,
      status: "paid",
      providerRef: "gw_late_expired",
    });
    const expiredWebhookRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("Content-Type", "application/json")
      .set("x-signature", expiredSigned.signature)
      .send(expiredSigned.raw);
    expect(expiredWebhookRes.status).toBe(200);

    const afterExpiredWebhook = await bookingModel.findById(pool, bookingExpired.id);
    expect(afterExpiredWebhook?.status).toBe("pending");
    expect(afterExpiredWebhook?.payment).toEqual({ id: expiredPayment.id, status: "refunded" });
    expect(confirmedHookSpy).not.toHaveBeenCalled();
  });

  it("POST /bookings/dev/payments/:paymentId/simulate works in non-prod and returns 404 in production", async () => {
    const booking = await bookingModel.create(pool, {
      userId: 97001,
      guestName: "Simulate Guest",
      roomId: 9207,
      roomNumber: "9207",
      roomType: "Deluxe",
      checkIn: "2028-09-01",
      checkOut: "2028-09-03",
      guests: 2,
      nights: 2,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "pending",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    const payment = await paymentModel.create(pool, {
      bookingId: booking.id,
      amount: booking.totalPrice,
      status: "pending",
    });

    const simRes = await request(app)
      .post(`/api/v1/bookings/dev/payments/${payment.id}/simulate`)
      .send({ status: "paid" });
    expect(simRes.status).toBe(200);
    expect(simRes.body).toEqual({ success: true, data: { received: true } });

    const confirmed = await bookingModel.findById(pool, booking.id);
    expect(confirmed?.status).toBe("confirmed");
    expect(confirmed?.payment).toEqual({ id: payment.id, status: "paid" });
    expect(confirmedHookSpy).toHaveBeenCalledTimes(1);

    const missingSimRes = await request(app)
      .post("/api/v1/bookings/dev/payments/999999999/simulate")
      .send({ status: "paid" });
    expect(missingSimRes.status).toBe(404);

    // Production mode disables the simulate route -> 404
    const prodApp = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger: createLogger("booking-prod-sim-test", { level: "silent", pretty: false }),
      jwtAccessSecret: TEST_ACCESS_SECRET,
      paymentWebhookSecret: TEST_WEBHOOK_SECRET,
      isProduction: true,
    });

    const prodSimRes = await request(prodApp)
      .post(`/api/v1/bookings/dev/payments/${payment.id}/simulate`)
      .send({ status: "paid" });
    expect(prodSimRes.status).toBe(404);
    expect(prodSimRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    // Explicit opt-in flag allows demo simulate route when testing production stack locally
    const prodEnabledApp = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger: createLogger("booking-prod-sim-enabled-test", { level: "silent", pretty: false }),
      jwtAccessSecret: TEST_ACCESS_SECRET,
      paymentWebhookSecret: TEST_WEBHOOK_SECRET,
      isProduction: true,
      enableDevPayment: true,
    });

    const missingEnabledRes = await request(prodEnabledApp)
      .post("/api/v1/bookings/dev/payments/999999999/simulate")
      .send({ status: "paid" });
    expect(missingEnabledRes.status).toBe(404);
    expect(missingEnabledRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    // Default hook no-ops resolve cleanly.
    await expect(onBookingConfirmed(confirmed!)).resolves.toBeUndefined();
    await expect(onBookingCancelled(confirmed!)).resolves.toBeUndefined();
  });
});
