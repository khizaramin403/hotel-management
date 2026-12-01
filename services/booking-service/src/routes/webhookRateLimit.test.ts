import fs from "node:fs";
import path from "node:path";
import { createErrorHandler, createLogger, createRedis } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import express from "express";
import type Redis from "ioredis";
import request from "supertest";
import type { DbExecutor } from "../models/types";
import { createBookingRouter } from "./index";

function loadRedisUrl(): string {
  const fromEnv = process.env.REDIS_URL?.trim();
  if (fromEnv) {
    return fromEnv;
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
        if (key === "REDIS_URL" && value) {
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

  return "redis://localhost:6379";
}

describe("booking-service public webhook rate limits", () => {
  let redis: Redis;
  let app: express.Express;
  const testPrefix = `rl-booking-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  beforeAll(() => {
    redis = createRedis(loadRedisUrl());
    const logger = createLogger("booking-webhook-rl-test", { level: "silent", pretty: false });
    const dummyDb = { query: jest.fn().mockResolvedValue({ rows: [] }) } as unknown as DbExecutor;

    app = express();
    app.set("trust proxy", 1);
    app.use(
      "/api/v1/bookings",
      createBookingRouter(dummyDb, {
        redis,
        rateLimitPrefix: testPrefix,
        isProduction: false,
        logger,
        paymentWebhookSecret: "test-webhook-secret-123456",
      }),
    );
    app.use(createErrorHandler({ logger }));
  });

  afterAll(async () => {
    const keys = await redis.keys(`${testPrefix}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await redis.quit();
  });

  it("rate-limits POST /webhooks/payment after 60 requests per minute per IP", async () => {
    const clientIp = "203.0.113.50";

    for (let attempt = 1; attempt <= 60; attempt += 1) {
      const res = await request(app)
        .post("/api/v1/bookings/webhooks/payment")
        .set("X-Forwarded-For", clientIp)
        .set("Content-Type", "application/json")
        .send("{}");
      expect(res.status).not.toBe(429);
    }

    const blocked = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("X-Forwarded-For", clientIp)
      .set("Content-Type", "application/json")
      .send("{}");

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(blocked.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.RATE_LIMITED,
        message: "Too many requests, please try again later",
      },
    });

    const otherIpRes = await request(app)
      .post("/api/v1/bookings/webhooks/payment")
      .set("X-Forwarded-For", "203.0.113.51")
      .set("Content-Type", "application/json")
      .send("{}");
    expect(otherIpRes.status).not.toBe(429);
  });

  it("rate-limits non-production /dev/payments/:paymentId/simulate endpoint per IP", async () => {
    const devClientIp = "203.0.113.60";

    for (let attempt = 1; attempt <= 60; attempt += 1) {
      const res = await request(app)
        .post("/api/v1/bookings/dev/payments/1/simulate")
        .set("X-Forwarded-For", devClientIp)
        .send({ outcome: "succeeded" });
      expect(res.status).not.toBe(429);
    }

    const blocked = await request(app)
      .post("/api/v1/bookings/dev/payments/1/simulate")
      .set("X-Forwarded-For", devClientIp)
      .send({ outcome: "succeeded" });

    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe(ERROR_CODE.RATE_LIMITED);
  });
});
