import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createLogger, createPool } from "@hotel/service-kit";
import { ERROR_CODE, type Role, type Room } from "@hotel/shared";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { bookingModel } from "../models/bookingModel";

const TEST_ACCESS_SECRET = "availability-test-access-secret-123";
const TEST_INTERNAL_KEY = "availability-test-internal-key-456";
const TEST_WEBHOOK_SECRET = "availability-test-webhook-secret-789";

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

  throw new Error("DATABASE_URL is required to run booking-service availability tests");
}

function signTestJwt(user: { id: number; role: Role; name: string; email: string }): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      ...user,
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

function futureDate(offsetDays: number): string {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

describe("POST /internal/availability", () => {
  let pool: Pool;
  let roomStubServer: http.Server;
  let roomStubUrl: string;
  let app: ReturnType<typeof createApp>;

  const stubRoom: Room = {
    id: 9801,
    number: "AV-9801",
    type: "Deluxe",
    pricePerNight: 14000,
    capacity: 2,
    facilities: ["Wi-Fi"],
    description: "Availability stub room",
    isActive: true,
    coverImage: null,
  };

  beforeAll(async () => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "bookings");

    roomStubServer = http.createServer((req, res) => {
      if (req.headers["x-internal-key"] !== TEST_INTERNAL_KEY) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ success: false, error: { code: "FORBIDDEN", message: "Forbidden" } }),
        );
        return;
      }

      if (req.method === "GET" && req.url === `/internal/rooms/${stubRoom.id}`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, data: stubRoom }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: "Room not found" } }),
      );
    });

    await new Promise<void>((resolve) => {
      roomStubServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = roomStubServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind room stub server");
    }
    roomStubUrl = `http://127.0.0.1:${addr.port}`;

    const logger = createLogger("booking-availability-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      internalKey: TEST_INTERNAL_KEY,
      paymentWebhookSecret: TEST_WEBHOOK_SECRET,
      roomServiceUrl: roomStubUrl,
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 98000 AND 98999");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 98000 AND 98999");
    await Promise.all([
      pool.end(),
      new Promise<void>((resolve, reject) => {
        roomStubServer.close((err) => (err ? reject(err) : resolve()));
        roomStubServer.closeAllConnections?.();
      }),
    ]);
  });

  it("enforces x-internal-key and validates checkIn/checkOut payload", async () => {
    const missingKeyRes = await request(app).post("/internal/availability").send({
      checkIn: "2027-06-01",
      checkOut: "2027-06-05",
    });
    expect(missingKeyRes.status).toBe(403);
    expect(missingKeyRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const wrongKeyRes = await request(app)
      .post("/internal/availability")
      .set("x-internal-key", "wrong-key")
      .send({
        checkIn: "2027-06-01",
        checkOut: "2027-06-05",
      });
    expect(wrongKeyRes.status).toBe(403);
    expect(wrongKeyRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const invalidPayloads = [
      {},
      { checkIn: "2027-06-05", checkOut: "2027-06-05" },
      { checkIn: "2027-06-05", checkOut: "2027-06-01" },
      { checkIn: "2027-02-30", checkOut: "2027-03-02" },
      { checkIn: "2027-06-01", checkOut: "2027-07-05" },
    ];

    for (const payload of invalidPayloads) {
      const res = await request(app)
        .post("/internal/availability")
        .set("x-internal-key", TEST_INTERNAL_KEY)
        .send(payload);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    }
  });

  it("returns distinct unavailableRoomIds in one query for non-cancelled overlapping bookings only", async () => {
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await bookingModel.create(pool, {
      userId: 98001,
      guestName: "Pending Guest",
      roomId: 9810,
      roomNumber: "9810",
      roomType: "Single",
      checkIn: "2027-08-10",
      checkOut: "2027-08-14",
      guests: 1,
      nights: 4,
      subtotal: 24000,
      taxAmount: 2400,
      totalPrice: 26400,
      status: "pending",
      expiresAt,
      idempotencyKey: crypto.randomUUID(),
    });
    await bookingModel.create(pool, {
      userId: 98002,
      guestName: "Confirmed Guest",
      roomId: 9811,
      roomNumber: "9811",
      roomType: "Double",
      checkIn: "2027-08-12",
      checkOut: "2027-08-15",
      guests: 2,
      nights: 3,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "confirmed",
      expiresAt: null,
      idempotencyKey: crypto.randomUUID(),
    });
    await bookingModel.create(pool, {
      userId: 98003,
      guestName: "CheckedIn Guest",
      roomId: 9812,
      roomNumber: "9812",
      roomType: "Deluxe",
      checkIn: "2027-08-09",
      checkOut: "2027-08-11",
      guests: 2,
      nights: 2,
      subtotal: 30000,
      taxAmount: 3000,
      totalPrice: 33000,
      status: "checked_in",
      expiresAt: null,
      idempotencyKey: crypto.randomUUID(),
    });
    await bookingModel.create(pool, {
      userId: 98004,
      guestName: "CheckedOut Guest",
      roomId: 9813,
      roomNumber: "9813",
      roomType: "Suite",
      checkIn: "2027-08-13",
      checkOut: "2027-08-16",
      guests: 2,
      nights: 3,
      subtotal: 75000,
      taxAmount: 7500,
      totalPrice: 82500,
      status: "checked_out",
      expiresAt: null,
      idempotencyKey: crypto.randomUUID(),
    });
    // Cancelled overlap + adjacent boundary booking must NOT make rooms unavailable.
    await bookingModel.create(pool, {
      userId: 98005,
      guestName: "Cancelled Guest",
      roomId: 9814,
      roomNumber: "9814",
      roomType: "Single",
      checkIn: "2027-08-10",
      checkOut: "2027-08-14",
      guests: 1,
      nights: 4,
      subtotal: 24000,
      taxAmount: 2400,
      totalPrice: 26400,
      status: "cancelled",
      expiresAt: null,
      idempotencyKey: crypto.randomUUID(),
    });
    await bookingModel.create(pool, {
      userId: 98006,
      guestName: "Adjacent Guest",
      roomId: 9815,
      roomNumber: "9815",
      roomType: "Single",
      checkIn: "2027-08-14",
      checkOut: "2027-08-16",
      guests: 1,
      nights: 2,
      subtotal: 12000,
      taxAmount: 1200,
      totalPrice: 13200,
      status: "confirmed",
      expiresAt: null,
      idempotencyKey: crypto.randomUUID(),
    });
    // Another non-overlapping future booking on room 9810 ensures DISTINCT deduplication.
    await bookingModel.create(pool, {
      userId: 98007,
      guestName: "Later Booking",
      roomId: 9810,
      roomNumber: "9810",
      roomType: "Single",
      checkIn: "2027-08-14",
      checkOut: "2027-08-16",
      guests: 1,
      nights: 2,
      subtotal: 12000,
      taxAmount: 1200,
      totalPrice: 13200,
      status: "confirmed",
      expiresAt: null,
      idempotencyKey: crypto.randomUUID(),
    });

    const querySpy = jest.spyOn(pool, "query");

    const overlapRes = await request(app)
      .post("/internal/availability")
      .set("x-internal-key", TEST_INTERNAL_KEY)
      .send({ checkIn: "2027-08-10", checkOut: "2027-08-14" });

    expect(overlapRes.status).toBe(200);
    expect(overlapRes.body).toEqual({
      success: true,
      data: {
        unavailableRoomIds: expect.arrayContaining([9810, 9811, 9812, 9813]),
      },
    });
    expect(overlapRes.body.data.unavailableRoomIds).not.toContain(9814);
    expect(overlapRes.body.data.unavailableRoomIds).not.toContain(9815);
    expect(querySpy).toHaveBeenCalledTimes(1);

    const adjacentBeforeRes = await request(app)
      .post("/internal/availability")
      .set("x-internal-key", TEST_INTERNAL_KEY)
      .send({ checkIn: "2027-08-05", checkOut: "2027-08-09" });
    expect(adjacentBeforeRes.status).toBe(200);
    for (const testRoomId of [9810, 9811, 9812, 9813, 9814, 9815]) {
      expect(adjacentBeforeRes.body.data.unavailableRoomIds).not.toContain(testRoomId);
    }
  });

  it("reflects booking creation (backed by room-service stub) and cancellation in availability", async () => {
    const guestToken = signTestJwt({
      id: 98020,
      role: "guest",
      name: "Stub Flow Guest",
      email: "stub-flow@example.com",
    });
    const checkIn = futureDate(30);
    const checkOut = futureDate(33);

    const beforeRes = await request(app)
      .post("/internal/availability")
      .set("x-internal-key", TEST_INTERNAL_KEY)
      .send({ checkIn, checkOut });
    expect(beforeRes.status).toBe(200);
    expect(beforeRes.body.data.unavailableRoomIds).not.toContain(stubRoom.id);

    const createRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        roomId: stubRoom.id,
        checkIn,
        checkOut,
        guests: 2,
      });
    expect(createRes.status).toBe(201);
    const bookingId = createRes.body.data.id as number;

    const duringRes = await request(app)
      .post("/internal/availability")
      .set("x-internal-key", TEST_INTERNAL_KEY)
      .send({ checkIn, checkOut });
    expect(duringRes.status).toBe(200);
    expect(duringRes.body.data.unavailableRoomIds).toContain(stubRoom.id);

    const cancelRes = await request(app)
      .patch(`/api/v1/bookings/${bookingId}/cancel`)
      .set("Cookie", `access_token=${guestToken}`);
    expect(cancelRes.status).toBe(200);

    const afterCancelRes = await request(app)
      .post("/internal/availability")
      .set("x-internal-key", TEST_INTERNAL_KEY)
      .send({ checkIn, checkOut });
    expect(afterCancelRes.status).toBe(200);
    expect(afterCancelRes.body.data.unavailableRoomIds).not.toContain(stubRoom.id);
  });
});
