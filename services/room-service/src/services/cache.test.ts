import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool, createRedis, type Logger } from "@hotel/service-kit";
import type { Role } from "@hotel/shared";
import type Redis from "ioredis";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { roomModel } from "../models/roomModel";
import {
  buildRoomDetailCacheKey,
  buildRoomListCacheKey,
  createRoomCache,
  invalidateRooms,
  ROOM_DETAIL_TTL_SECONDS,
  ROOM_LIST_TTL_SECONDS,
  sanitizeQueryParams,
} from "./cache";

const TEST_ACCESS_SECRET = "cache-route-test-access-secret-123";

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
    throw new Error("DATABASE_URL is required to run room-service cache tests");
  }

  return {
    databaseUrl,
    redisUrl: redisUrl || "redis://localhost:6379",
  };
}

function signTestAccessJwt(role: Role): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id: role === "admin" ? 9101 : 9102,
      role,
      name: `${role} cache tester`,
      email: `${role}-cache@example.com`,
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

describe("Room cache key builder", () => {
  it("builds deterministic keys from sorted and sanitized query params", () => {
    expect(
      sanitizeQueryParams({
        z: "  hello  ",
        empty: "   ",
        missing: undefined,
        nothing: null,
        badNum: Number.NaN,
        a: 10,
        b: true,
      }),
    ).toEqual({
      a: 10,
      b: true,
      z: "hello",
    });

    const keyA = buildRoomListCacheKey(
      {
        page: 1,
        limit: 12,
        type: "Deluxe",
        q: " 201 ",
        minPrice: 10000,
        unused: "",
      },
      "rooms-unit:",
    );
    const keyB = buildRoomListCacheKey(
      {
        minPrice: 10000,
        q: "201",
        type: "Deluxe",
        limit: 12,
        page: 1,
      },
      "rooms-unit",
    );

    expect(keyA).toBe(keyB);
    expect(keyA).toBe("rooms-unit:list:limit=12&minPrice=10000&page=1&q=201&type=Deluxe");
    expect(buildRoomListCacheKey({}, "rooms-unit:")).toBe("rooms-unit:list:default");
    expect(buildRoomDetailCacheKey(42, "rooms-unit:")).toBe("rooms-unit:detail:42");
  });
});

describe("Room Redis cache integration and fail-open behavior", () => {
  let pool: Pool;
  let redis: Redis;
  let app: ReturnType<typeof createApp>;
  const cachePrefix = `rooms-cache-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}:`;

  beforeAll(() => {
    const { databaseUrl, redisUrl } = loadEnvValues();
    pool = createPool(databaseUrl, "rooms");
    redis = createRedis(redisUrl);
    const logger = createLogger("room-service-cache-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      redis,
      cachePrefix,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      isProduction: false,
    });
  });

  beforeEach(async () => {
    await invalidateRooms(redis, { prefix: cachePrefix });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query("DELETE FROM rooms.rooms WHERE number LIKE 'RCACHE-%'");
    await invalidateRooms(redis, { prefix: cachePrefix });
  });

  afterAll(async () => {
    await invalidateRooms(redis, { prefix: cachePrefix });
    await Promise.all([pool.end(), redis.quit()]);
  });

  it("caches public list responses with 60 s TTL and serves second identical request as HIT", async () => {
    const listSpy = jest.spyOn(roomModel, "list");

    const first = await request(app).get("/api/v1/rooms?type=Deluxe&page=1&limit=12");
    expect(first.status).toBe(200);
    expect(first.headers["x-cache"]).toBe("MISS");
    expect(listSpy).toHaveBeenCalledTimes(1);

    const expectedKey = buildRoomListCacheKey({ type: "Deluxe", page: 1, limit: 12 }, cachePrefix);
    const ttl = await redis.ttl(expectedKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(ROOM_LIST_TTL_SECONDS);

    // Same params in different URL order hit the exact same sorted key.
    const second = await request(app).get("/api/v1/rooms?limit=12&page=1&type=Deluxe");
    expect(second.status).toBe(200);
    expect(second.headers["x-cache"]).toBe("HIT");
    expect(second.body).toEqual(first.body);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it("uses distinct cache keys for different query params and caches room detail with 120 s TTL", async () => {
    const listSpy = jest.spyOn(roomModel, "list");
    const detailSpy = jest.spyOn(roomModel, "findById");

    const deluxeRes = await request(app).get("/api/v1/rooms?type=Deluxe");
    const suiteRes = await request(app).get("/api/v1/rooms?type=Suite");
    expect(deluxeRes.headers["x-cache"]).toBe("MISS");
    expect(suiteRes.headers["x-cache"]).toBe("MISS");
    expect(deluxeRes.body.data).not.toEqual(suiteRes.body.data);
    expect(listSpy).toHaveBeenCalledTimes(2);

    const roomId = deluxeRes.body.data[0].id as number;
    const detailFirst = await request(app).get(`/api/v1/rooms/${roomId}`);
    expect(detailFirst.status).toBe(200);
    expect(detailFirst.headers["x-cache"]).toBe("MISS");
    expect(detailSpy).toHaveBeenCalledTimes(1);

    const detailKey = buildRoomDetailCacheKey(roomId, cachePrefix);
    const detailTtl = await redis.ttl(detailKey);
    expect(detailTtl).toBeGreaterThan(ROOM_LIST_TTL_SECONDS);
    expect(detailTtl).toBeLessThanOrEqual(ROOM_DETAIL_TTL_SECONDS);

    const detailSecond = await request(app).get(`/api/v1/rooms/${roomId}`);
    expect(detailSecond.status).toBe(200);
    expect(detailSecond.headers["x-cache"]).toBe("HIT");
    expect(detailSecond.body).toEqual(detailFirst.body);
    expect(detailSpy).toHaveBeenCalledTimes(1);
  });

  it("never caches admin responses and invalidates cached keys via SCAN (never KEYS)", async () => {
    const inactive = await roomModel.create(pool, {
      number: "RCACHE-INACTIVE",
      type: "Single",
      pricePerNight: 7000,
      capacity: 1,
      facilities: ["Wi-Fi"],
      description: "Inactive room not cached publicly",
    });
    await roomModel.softDelete(pool, inactive.id);

    const adminToken = signTestAccessJwt("admin");
    const adminList1 = await request(app)
      .get("/api/v1/rooms?q=RCACHE-&includeInactive=true")
      .set("Cookie", `access_token=${adminToken}`);
    expect(adminList1.status).toBe(200);
    expect(adminList1.headers["x-cache"]).toBe("MISS");
    expect(adminList1.body.data).toHaveLength(1);

    // Public query with same search still goes to DB and never sees the inactive room.
    const publicList = await request(app).get("/api/v1/rooms?q=RCACHE-");
    expect(publicList.status).toBe(200);
    expect(publicList.headers["x-cache"]).toBe("MISS");
    expect(publicList.body.data).toEqual([]);

    const adminDetail = await request(app)
      .get(`/api/v1/rooms/${inactive.id}`)
      .set("Cookie", `access_token=${adminToken}`);
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.headers["x-cache"]).toBe("MISS");

    const publicDetail = await request(app).get(`/api/v1/rooms/${inactive.id}`);
    expect(publicDetail.status).toBe(404);

    // Populate list and detail keys, then invalidate with SCAN and verify KEYS is never called.
    const listRes = await request(app).get("/api/v1/rooms?type=Single");
    const singleId = listRes.body.data[0].id as number;
    await request(app).get(`/api/v1/rooms/${singleId}`);

    const keysSpy = jest.spyOn(redis, "keys");
    const scanSpy = jest.spyOn(redis, "scan");
    const deleted = await invalidateRooms(redis, { prefix: cachePrefix });
    expect(deleted).toBeGreaterThanOrEqual(2);
    expect(scanSpy).toHaveBeenCalled();
    expect(keysSpy).not.toHaveBeenCalled();

    const afterInvalidationList = await request(app).get("/api/v1/rooms?type=Single");
    const afterInvalidationDetail = await request(app).get(`/api/v1/rooms/${singleId}`);
    expect(afterInvalidationList.headers["x-cache"]).toBe("MISS");
    expect(afterInvalidationDetail.headers["x-cache"]).toBe("MISS");
  });

  it("omits x-cache header in production while still serving cached responses", async () => {
    const logger = createLogger("room-service-prod-cache-test", { level: "silent", pretty: false });
    const prodApp = createApp({
      db: pool,
      redis,
      cachePrefix,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      isProduction: true,
    });
    const listSpy = jest.spyOn(roomModel, "list");

    const first = await request(prodApp).get("/api/v1/rooms?type=Family");
    const second = await request(prodApp).get("/api/v1/rooms?type=Family");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers["x-cache"]).toBeUndefined();
    expect(second.headers["x-cache"]).toBeUndefined();
    expect(second.body).toEqual(first.body);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it("fails open to database and logs a warning when Redis is down or errors", async () => {
    const downRedis = createRedis("redis://127.0.0.1:6399", {
      lazyConnect: true,
      connectTimeout: 50,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
      enableOfflineQueue: false,
    });
    await downRedis.connect().catch(() => {});

    const warnSpy = jest.fn();
    const mockLogger = {
      info: jest.fn(),
      warn: warnSpy,
      error: jest.fn(),
      debug: jest.fn(),
    } as unknown as Logger;

    try {
      const failOpenApp = createApp({
        db: pool,
        redis: downRedis,
        cachePrefix,
        allowedOrigins: "http://localhost:3000,http://localhost:8080",
        logger: mockLogger,
        jwtAccessSecret: TEST_ACCESS_SECRET,
        isProduction: false,
      });

      const listRes = await request(failOpenApp).get("/api/v1/rooms?type=Deluxe");
      expect(listRes.status).toBe(200);
      expect(listRes.headers["x-cache"]).toBe("MISS");
      expect(listRes.body.data.length).toBeGreaterThanOrEqual(4);
      expect(warnSpy).toHaveBeenCalled();

      const firstId = listRes.body.data[0].id as number;
      const detailRes = await request(failOpenApp).get(`/api/v1/rooms/${firstId}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.headers["x-cache"]).toBe("MISS");
      expect(detailRes.body.data.id).toBe(firstId);

      const cache = createRoomCache({ redis: downRedis, logger: mockLogger, prefix: cachePrefix });
      expect(await cache.invalidateRooms()).toBe(0);
    } finally {
      downRedis.disconnect();
    }
  });

  it("fails open and logs a warning if Redis rejects on get/set/scan commands", async () => {
    const warnSpy = jest.fn();
    const mockLogger = {
      info: jest.fn(),
      warn: warnSpy,
      error: jest.fn(),
      debug: jest.fn(),
    } as unknown as Logger;

    const brokenRedis = {
      status: "ready",
      get: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      set: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      scan: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
      del: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")),
    } as unknown as Redis;

    const resilientApp = createApp({
      db: pool,
      redis: brokenRedis,
      cachePrefix,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger: mockLogger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      isProduction: false,
    });

    const res = await request(resilientApp).get("/api/v1/rooms?type=Single");
    expect(res.status).toBe(200);
    expect(res.headers["x-cache"]).toBe("MISS");
    expect(res.body.data.length).toBeGreaterThanOrEqual(2);
    expect(warnSpy).toHaveBeenCalledTimes(2); // get + set warnings

    expect(await invalidateRooms(brokenRedis, { prefix: cachePrefix, logger: mockLogger })).toBe(0);
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });
});
