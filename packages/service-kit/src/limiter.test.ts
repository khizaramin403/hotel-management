import fs from "node:fs";
import path from "node:path";
import { ERROR_CODE } from "@hotel/shared";
import express from "express";
import type Redis from "ioredis";
import request from "supertest";
import { createRedis, ipKeyGenerator, limiter } from "./index";

function loadRedisUrlFromRootEnv(): string {
  if (process.env.REDIS_URL?.trim()) {
    return process.env.REDIS_URL.trim();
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

describe("limiter middleware (Redis-backed)", () => {
  let redis: Redis;
  const testPrefix = `rl-kit-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  beforeAll(() => {
    redis = createRedis(loadRedisUrlFromRootEnv());
  });

  afterAll(async () => {
    const keys = await redis.keys(`${testPrefix}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await redis.quit();
  });

  it("allows up to max requests and returns 429 RATE_LIMITED with Retry-After once exceeded", async () => {
    const app = express();
    app.use(express.json());
    app.post(
      "/limited",
      limiter({
        name: "basic",
        windowMs: 60_000,
        max: 2,
        prefix: testPrefix,
        redis,
        keyGenerator: (req) =>
          `${ipKeyGenerator(req.ip ?? "127.0.0.1")}:${String(req.headers["x-user-key"] ?? "anon")}`,
      }),
      (_req, res) => {
        res.json({ ok: true });
      },
    );

    const first = await request(app).post("/limited").set("x-user-key", "u1");
    expect(first.status).toBe(200);

    const second = await request(app).post("/limited").set("x-user-key", "u1");
    expect(second.status).toBe(200);

    const third = await request(app).post("/limited").set("x-user-key", "u1");
    expect(third.status).toBe(429);
    expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
    expect(third.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.RATE_LIMITED,
        message: "Too many requests, please try again later",
      },
    });

    const otherKey = await request(app).post("/limited").set("x-user-key", "u2");
    expect(otherKey.status).toBe(200);
  });
});
