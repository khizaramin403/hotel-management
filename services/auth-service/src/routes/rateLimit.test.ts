import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool, createRedis } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import type Redis from "ioredis";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { parseTrustProxy } from "../config/env";

const TEST_ACCESS_SECRET = "ratelimit-test-access-secret-123456";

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
    throw new Error("DATABASE_URL is required to run rate limit tests");
  }

  return {
    databaseUrl,
    redisUrl: redisUrl || "redis://localhost:6379",
  };
}

describe("parseTrustProxy", () => {
  it("defaults to 1 in production and false otherwise, while parsing explicit values", () => {
    expect(parseTrustProxy(undefined, "production")).toBe(1);
    expect(parseTrustProxy("", "production")).toBe(1);
    expect(parseTrustProxy(undefined, "development")).toBe(false);
    expect(parseTrustProxy("1", "development")).toBe(1);
    expect(parseTrustProxy("2", "production")).toBe(2);
    expect(parseTrustProxy("0", "production")).toBe(false);
    expect(parseTrustProxy("false", "production")).toBe(false);
    expect(parseTrustProxy("loopback", "development")).toBe("loopback");
  });
});

describe("auth-service Redis rate limits", () => {
  let pool: Pool;
  let redis: Redis;
  let app: ReturnType<typeof createApp>;
  const testPrefix = `rl-auth-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  beforeAll(() => {
    const { databaseUrl, redisUrl } = loadEnvValues();
    pool = createPool(databaseUrl, "auth");
    redis = createRedis(redisUrl);
    const logger = createLogger("auth-service-ratelimit-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      redis,
      rateLimitPrefix: testPrefix,
      trustProxy: 1,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      jwtAccessTtl: "15m",
      isProduction: false,
    });
  });

  afterAll(async () => {
    const keys = await redis.keys(`${testPrefix}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await Promise.all([pool.end(), redis.quit()]);
  });

  it("blocks the 11th login with 429 and Retry-After while keeping counters separate per email and IP", async () => {
    const clientIp = "203.0.113.10";
    const emailA = `rl-login-a-${Date.now()}@example.com`;
    const emailB = `rl-login-b-${Date.now()}@example.com`;

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const res = await request(app)
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", clientIp)
        .send({
          email: attempt % 2 === 0 ? emailA.toUpperCase() : emailA,
          password: "WrongPassword1",
        });
      expect(res.status).toBe(401);
    }

    const eleventh = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", clientIp)
      .send({ email: emailA, password: "WrongPassword1" });

    expect(eleventh.status).toBe(429);
    expect(Number(eleventh.headers["retry-after"])).toBeGreaterThan(0);
    expect(eleventh.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.RATE_LIMITED,
        message: "Too many requests, please try again later",
      },
    });

    // Different email from the same IP has its own independent counter.
    const differentEmailRes = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", clientIp)
      .send({ email: emailB, password: "WrongPassword1" });
    expect(differentEmailRes.status).toBe(401);

    // Same blocked email from a different forwarded IP is not blocked (TRUST_PROXY enabled).
    const differentIpRes = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", "203.0.113.11")
      .send({ email: emailA, password: "WrongPassword1" });
    expect(differentIpRes.status).toBe(401);
  });

  it("limits register to 5 per hour per IP and refresh to 30 per 15 minutes per IP", async () => {
    const registerIp = "203.0.113.20";
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post("/api/v1/auth/register")
        .set("X-Forwarded-For", registerIp)
        .send({});
      expect(res.status).toBe(422);
    }

    const sixthRegister = await request(app)
      .post("/api/v1/auth/register")
      .set("X-Forwarded-For", registerIp)
      .send({});
    expect(sixthRegister.status).toBe(429);
    expect(Number(sixthRegister.headers["retry-after"])).toBeGreaterThan(0);
    expect(sixthRegister.body.error.code).toBe(ERROR_CODE.RATE_LIMITED);

    const refreshIp = "203.0.113.30";
    for (let i = 0; i < 30; i += 1) {
      const res = await request(app).post("/api/v1/auth/refresh").set("X-Forwarded-For", refreshIp);
      expect(res.status).toBe(401);
    }

    const thirtyFirstRefresh = await request(app)
      .post("/api/v1/auth/refresh")
      .set("X-Forwarded-For", refreshIp);
    expect(thirtyFirstRefresh.status).toBe(429);
    expect(Number(thirtyFirstRefresh.headers["retry-after"])).toBeGreaterThan(0);
    expect(thirtyFirstRefresh.body.error.code).toBe(ERROR_CODE.RATE_LIMITED);
  });

  it("limits other auth routes to 100 per minute per IP without counting login/register/refresh", async () => {
    const generalIp = "203.0.113.40";

    // Hitting /login should not decrement the general 100/min counter.
    const loginRes = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", generalIp)
      .send({ email: `rl-skip-${Date.now()}@example.com`, password: "WrongPassword1" });
    expect(loginRes.status).toBe(401);

    for (let i = 0; i < 100; i += 1) {
      const res = await request(app).get("/api/v1/auth/me").set("X-Forwarded-For", generalIp);
      expect(res.status).toBe(401);
    }

    const overLimit = await request(app).get("/api/v1/auth/me").set("X-Forwarded-For", generalIp);
    expect(overLimit.status).toBe(429);
    expect(Number(overLimit.headers["retry-after"])).toBeGreaterThan(0);
    expect(overLimit.body.error.code).toBe(ERROR_CODE.RATE_LIMITED);
  });
});
