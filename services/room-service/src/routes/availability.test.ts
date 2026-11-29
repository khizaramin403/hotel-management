import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createPool, createRedis, type Logger } from "@hotel/service-kit";
import { ERROR_CODE, type Room } from "@hotel/shared";
import type Redis from "ioredis";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { roomModel } from "../models/roomModel";
import { createBookingClient } from "../services/bookingClient";
import {
  buildRoomListCacheKey,
  invalidateRooms,
  ROOM_DATE_LIST_TTL_SECONDS,
} from "../services/cache";

const TEST_ACCESS_SECRET = "room-avail-test-access-secret-123";
const TEST_INTERNAL_KEY = "room-avail-test-internal-key-456";

function loadEnvValues(): { databaseUrl: string; redisUrl: string } {
  let databaseUrl = process.env.DATABASE_URL?.trim();
  let redisUrl = process.env.REDIS_URL?.trim();

  if (!databaseUrl || !redisUrl) {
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
          if (key === "DATABASE_URL" && !databaseUrl && value) {
            databaseUrl = value;
          }
          if (key === "REDIS_URL" && !redisUrl && value) {
            redisUrl = value;
          }
        }
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }

  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run room-service availability tests");
  }

  return {
    databaseUrl,
    redisUrl: redisUrl || "redis://localhost:6379",
  };
}

type StubMode = "normal" | "flakyOnce" | "always503" | "timeout" | "badPayload";

describe("Room availability integration with booking-service HTTP stub", () => {
  let pool: Pool;
  let redis: Redis;
  let bookingStubServer: http.Server;
  let bookingStubUrl: string;
  let stubMode: StubMode = "normal";
  let stubUnavailableRoomIds: number[] = [];
  let stubRequestCount = 0;
  let lastStubBody: unknown = null;
  let app: ReturnType<typeof createApp>;
  let warnSpy: jest.Mock;
  let errorSpy: jest.Mock;

  const cachePrefix = `rooms-avail-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}:`;

  beforeAll(async () => {
    const { databaseUrl, redisUrl } = loadEnvValues();
    pool = createPool(databaseUrl, "rooms");
    redis = createRedis(redisUrl);

    bookingStubServer = http.createServer((req, res) => {
      if (req.url !== "/internal/availability" || req.method !== "POST") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: "Not found" } }),
        );
        return;
      }

      if (req.headers["x-internal-key"] !== TEST_INTERNAL_KEY) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ success: false, error: { code: "FORBIDDEN", message: "Forbidden" } }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on("end", () => {
        stubRequestCount += 1;
        try {
          lastStubBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          lastStubBody = null;
        }

        if (stubMode === "timeout") {
          return;
        }

        if (stubMode === "always503" || (stubMode === "flakyOnce" && stubRequestCount === 1)) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              success: false,
              error: { code: "INTERNAL_ERROR", message: "Booking service unavailable" },
            }),
          );
          return;
        }

        if (stubMode === "badPayload") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, data: { invalid: true } }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: { unavailableRoomIds: stubUnavailableRoomIds },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => {
      bookingStubServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = bookingStubServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind booking stub server");
    }
    bookingStubUrl = `http://127.0.0.1:${addr.port}`;

    warnSpy = jest.fn();
    errorSpy = jest.fn();
    const mockLogger = {
      info: jest.fn(),
      warn: warnSpy,
      error: errorSpy,
      debug: jest.fn(),
    } as unknown as Logger;

    app = createApp({
      db: pool,
      redis,
      cachePrefix,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger: mockLogger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      internalKey: TEST_INTERNAL_KEY,
      bookingServiceUrl: bookingStubUrl,
      isProduction: false,
    });
  });

  beforeEach(async () => {
    stubMode = "normal";
    stubUnavailableRoomIds = [];
    stubRequestCount = 0;
    lastStubBody = null;
    warnSpy.mockClear();
    errorSpy.mockClear();
    await invalidateRooms(redis, { prefix: cachePrefix });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query("DELETE FROM rooms.rooms WHERE number LIKE 'RTESTA-%'");
    await invalidateRooms(redis, { prefix: cachePrefix });
  });

  afterAll(async () => {
    await pool.query("DELETE FROM rooms.rooms WHERE number LIKE 'RTESTA-%'");
    await invalidateRooms(redis, { prefix: cachePrefix });
    await Promise.all([
      pool.end(),
      redis.quit(),
      new Promise<void>((resolve, reject) => {
        bookingStubServer.close((err) => (err ? reject(err) : resolve()));
        bookingStubServer.closeAllConnections?.();
      }),
    ]);
  });

  it("excludes unavailable rooms in SQL on GET /rooms and caches date queries for 15 s", async () => {
    const r1 = await roomModel.create(pool, {
      number: "RTESTA-101",
      type: "Deluxe",
      pricePerNight: 12000,
      capacity: 2,
      facilities: ["Wi-Fi"],
      description: "Available room 1",
    });
    const r2 = await roomModel.create(pool, {
      number: "RTESTA-102",
      type: "Deluxe",
      pricePerNight: 13000,
      capacity: 2,
      facilities: ["Wi-Fi"],
      description: "Unavailable room",
    });
    const r3 = await roomModel.create(pool, {
      number: "RTESTA-103",
      type: "Deluxe",
      pricePerNight: 14000,
      capacity: 2,
      facilities: ["Wi-Fi"],
      description: "Available room 2",
    });

    stubUnavailableRoomIds = [r2.id];

    const listSpy = jest.spyOn(roomModel, "list");

    const page1Res = await request(app).get(
      "/api/v1/rooms?q=RTESTA-&checkIn=2027-05-10&checkOut=2027-05-13&sort=price_asc&limit=1&page=1",
    );
    expect(page1Res.status).toBe(200);
    expect(page1Res.headers["x-cache"]).toBe("MISS");
    expect(page1Res.headers["x-availability"]).toBeUndefined();
    expect(lastStubBody).toEqual({ checkIn: "2027-05-10", checkOut: "2027-05-13" });
    expect((page1Res.body.data as Room[]).map((r) => r.id)).toEqual([r1.id]);
    expect(page1Res.body.meta).toEqual({
      page: 1,
      limit: 1,
      total: 2,
      totalPages: 2,
    });

    const page2Res = await request(app).get(
      "/api/v1/rooms?q=RTESTA-&checkIn=2027-05-10&checkOut=2027-05-13&sort=price_asc&limit=1&page=2",
    );
    expect(page2Res.status).toBe(200);
    expect((page2Res.body.data as Room[]).map((r) => r.id)).toEqual([r3.id]);
    expect(stubRequestCount).toBe(2);

    const cacheKey = buildRoomListCacheKey(
      {
        q: "RTESTA-",
        checkIn: "2027-05-10",
        checkOut: "2027-05-13",
        sort: "price_asc",
        limit: 1,
        page: 1,
      },
      cachePrefix,
    );
    expect(cacheKey).toContain("checkIn=2027-05-10");
    expect(cacheKey).toContain("checkOut=2027-05-13");

    const ttl = await redis.ttl(cacheKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(ROOM_DATE_LIST_TTL_SECONDS);

    // Identical query serves from cache without calling booking-service or DB again.
    const cachedRes = await request(app).get(
      "/api/v1/rooms?q=RTESTA-&checkIn=2027-05-10&checkOut=2027-05-13&sort=price_asc&limit=1&page=1",
    );
    expect(cachedRes.status).toBe(200);
    expect(cachedRes.headers["x-cache"]).toBe("HIT");
    expect(cachedRes.body).toEqual(page1Res.body);
    expect(stubRequestCount).toBe(2);
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it("retries once on transient 5xx before filtering available rooms", async () => {
    const r1 = await roomModel.create(pool, {
      number: "RTESTA-201",
      type: "Single",
      pricePerNight: 7000,
      capacity: 1,
      facilities: ["Wi-Fi"],
      description: "Recovered room 1",
    });
    const r2 = await roomModel.create(pool, {
      number: "RTESTA-202",
      type: "Single",
      pricePerNight: 7500,
      capacity: 1,
      facilities: ["Wi-Fi"],
      description: "Recovered room 2",
    });

    stubMode = "flakyOnce";
    stubUnavailableRoomIds = [r1.id];

    const res = await request(app).get(
      "/api/v1/rooms?q=RTESTA-20&checkIn=2027-05-18&checkOut=2027-05-20",
    );

    expect(res.status).toBe(200);
    expect(stubRequestCount).toBe(2);
    expect(res.headers["x-availability"]).toBeUndefined();
    expect((res.body.data as Room[]).map((r) => r.id)).toEqual([r2.id]);
  });

  it("fails open on GET /rooms when booking-service errors or times out, skips filter, logs warning, and sets x-availability: unknown", async () => {
    const r1 = await roomModel.create(pool, {
      number: "RTESTA-301",
      type: "Double",
      pricePerNight: 11000,
      capacity: 2,
      facilities: ["Wi-Fi"],
      description: "Fail-open room 1",
    });
    const r2 = await roomModel.create(pool, {
      number: "RTESTA-302",
      type: "Double",
      pricePerNight: 11500,
      capacity: 2,
      facilities: ["Wi-Fi"],
      description: "Fail-open room 2",
    });

    stubMode = "always503";
    stubUnavailableRoomIds = [r1.id];

    const failOpenRes = await request(app).get(
      "/api/v1/rooms?q=RTESTA-30&checkIn=2027-06-01&checkOut=2027-06-03",
    );

    expect(failOpenRes.status).toBe(200);
    expect(failOpenRes.headers["x-availability"]).toBe("unknown");
    expect(failOpenRes.headers["x-cache"]).toBe("MISS");
    expect(stubRequestCount).toBe(2);
    expect(warnSpy).toHaveBeenCalled();
    expect((failOpenRes.body.data as Room[]).map((r) => r.id)).toEqual(
      expect.arrayContaining([r1.id, r2.id]),
    );

    // Degraded fail-open result is never stored in Redis.
    const failOpenCacheKey = buildRoomListCacheKey(
      { q: "RTESTA-30", checkIn: "2027-06-01", checkOut: "2027-06-03", page: 1, limit: 12 },
      cachePrefix,
    );
    expect(await redis.get(failOpenCacheKey)).toBeNull();

    // Verify timeout behavior (with fast timeoutMs override on bookingClient) also retries once and fails open.
    stubMode = "timeout";
    stubRequestCount = 0;
    warnSpy.mockClear();

    const fastTimeoutLogger = {
      info: jest.fn(),
      warn: warnSpy,
      error: errorSpy,
      debug: jest.fn(),
    } as unknown as Logger;
    const timeoutApp = createApp({
      db: pool,
      redis,
      cachePrefix,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger: fastTimeoutLogger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      bookingClient: createBookingClient({
        baseUrl: bookingStubUrl,
        internalKey: TEST_INTERNAL_KEY,
        timeoutMs: 100,
        maxRetries: 1,
        logger: fastTimeoutLogger,
      }),
      isProduction: false,
    });

    const timeoutRes = await request(timeoutApp).get(
      "/api/v1/rooms?q=RTESTA-30&checkIn=2027-06-05&checkOut=2027-06-07",
    );
    expect(timeoutRes.status).toBe(200);
    expect(timeoutRes.headers["x-availability"]).toBe("unknown");
    expect(stubRequestCount).toBe(2);
    expect(warnSpy).toHaveBeenCalled();
  });

  it("returns availability pricing summary on GET /rooms/:id/availability, handles 404/422, and returns 500 when booking-service fails", async () => {
    const room = await roomModel.create(pool, {
      number: "RTESTA-401",
      type: "Suite",
      pricePerNight: 15555,
      capacity: 3,
      facilities: ["Wi-Fi", "Balcony"],
      description: "Pricing and availability room",
    });

    const availableRes = await request(app).get(
      `/api/v1/rooms/${room.id}/availability?checkIn=2027-07-10&checkOut=2027-07-13`,
    );
    expect(availableRes.status).toBe(200);
    expect(availableRes.body).toEqual({
      success: true,
      data: {
        available: true,
        nights: 3,
        subtotal: 46665,
        taxAmount: 4667,
        totalPrice: 51332,
      },
    });

    stubUnavailableRoomIds = [room.id];
    const unavailableRes = await request(app).get(
      `/api/v1/rooms/${room.id}/availability?checkIn=2027-07-10&checkOut=2027-07-13`,
    );
    expect(unavailableRes.status).toBe(200);
    expect(unavailableRes.body).toEqual({
      success: true,
      data: {
        available: false,
        nights: 3,
        subtotal: 46665,
        taxAmount: 4667,
        totalPrice: 51332,
      },
    });

    for (const invalidUrl of [
      `/api/v1/rooms/abc/availability?checkIn=2027-07-10&checkOut=2027-07-13`,
      `/api/v1/rooms/${room.id}/availability`,
      `/api/v1/rooms/${room.id}/availability?checkIn=2027-07-10`,
      `/api/v1/rooms/${room.id}/availability?checkIn=2027-07-13&checkOut=2027-07-10`,
      `/api/v1/rooms/${room.id}/availability?checkIn=2027-07-01&checkOut=2027-08-05`,
    ]) {
      const invalidRes = await request(app).get(invalidUrl);
      expect(invalidRes.status).toBe(422);
      expect(invalidRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    }

    const missingRoomRes = await request(app).get(
      "/api/v1/rooms/999999999/availability?checkIn=2027-07-10&checkOut=2027-07-13",
    );
    expect(missingRoomRes.status).toBe(404);
    expect(missingRoomRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    // Downstream booking-service failure on single-room check returns 500 INTERNAL_ERROR.
    stubMode = "always503";
    stubRequestCount = 0;
    const downstreamErrRes = await request(app).get(
      `/api/v1/rooms/${room.id}/availability?checkIn=2027-07-10&checkOut=2027-07-13`,
    );
    expect(downstreamErrRes.status).toBe(500);
    expect(downstreamErrRes.body.error.code).toBe(ERROR_CODE.INTERNAL_ERROR);
    expect(stubRequestCount).toBe(2);
    expect(errorSpy).toHaveBeenCalled();

    // Soft-deleted inactive room returns 404.
    stubMode = "normal";
    await roomModel.softDelete(pool, room.id);
    const inactiveRes = await request(app).get(
      `/api/v1/rooms/${room.id}/availability?checkIn=2027-07-10&checkOut=2027-07-13`,
    );
    expect(inactiveRes.status).toBe(404);
    expect(inactiveRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);
  });
});
