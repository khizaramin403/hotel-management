import express from "express";
import request from "supertest";
import { healthRouter } from "./health";

describe("healthRouter", () => {
  it("returns 200 ok without checks when db and redis are omitted", async () => {
    const app = express();
    app.use(healthRouter("auth-service"));

    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.service).toBe("auth-service");
    expect(typeof res.body.uptime).toBe("number");
    expect(res.body.checks).toBeUndefined();
  });

  it("returns 200 ok with checks when both db and redis succeed", async () => {
    const app = express();
    app.use(
      healthRouter("room-service", {
        db: { query: jest.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] }) },
        redis: { ping: jest.fn().mockResolvedValue("PONG") },
      }),
    );

    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "ok",
      service: "room-service",
      checks: { db: "ok", redis: "ok" },
    });
  });

  it("returns 503 degraded when database or redis fails or times out", async () => {
    const dbDownApp = express();
    dbDownApp.use(
      healthRouter("booking-service", {
        db: { query: jest.fn().mockRejectedValue(new Error("connection refused")) },
        redis: { ping: jest.fn().mockResolvedValue("PONG") },
      }),
    );

    const dbDownRes = await request(dbDownApp).get("/health");
    expect(dbDownRes.status).toBe(503);
    expect(dbDownRes.body).toMatchObject({
      status: "degraded",
      service: "booking-service",
      checks: { db: "down", redis: "ok" },
    });

    const redisTimeoutApp = express();
    redisTimeoutApp.use(
      healthRouter("chat-service", {
        db: { query: jest.fn().mockResolvedValue({ rows: [] }) },
        redis: {
          ping: () => new Promise<string>(() => {}),
        },
        timeoutMs: 25,
      }),
    );

    const redisDownRes = await request(redisTimeoutApp).get("/health");
    expect(redisDownRes.status).toBe(503);
    expect(redisDownRes.body).toMatchObject({
      status: "degraded",
      service: "chat-service",
      checks: { db: "ok", redis: "down" },
    });
  });
});
