import { ERROR_CODE } from "@hotel/shared";
import { createLogger } from "@hotel/service-kit";
import request from "supertest";
import { createApp } from "./app";
import { getEnv, parseTrustProxy } from "./config/env";

describe("room-service app scaffold", () => {
  const logger = createLogger("room-service", { level: "silent", pretty: false });
  const app = createApp({
    allowedOrigins: "http://localhost:3000,http://localhost:8080",
    logger,
  });

  it("returns 200 health payload on GET /health with security and request-id headers", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).toBeTruthy();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.body.status).toBe("ok");
    expect(res.body.service).toBe("room-service");
    expect(typeof res.body.uptime).toBe("number");
  });

  it("returns 404 NOT_FOUND envelope for unknown routes", async () => {
    const res = await request(app)
      .get("/api/v1/rooms/unknown-route")
      .set("x-request-id", "room-req-404");

    expect(res.status).toBe(404);
    expect(res.headers["x-request-id"]).toBe("room-req-404");
    expect(res.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.NOT_FOUND,
        message: "Route not found",
      },
    });
  });

  it("returns 400 BAD_REQUEST envelope for malformed JSON", async () => {
    const res = await request(app)
      .post("/api/v1/rooms")
      .set("Content-Type", "application/json")
      .send("{invalid-json");

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.BAD_REQUEST,
        message: "Malformed JSON",
      },
    });
  });

  it("enforces Origin check and CORS credentials from ALLOWED_ORIGINS", async () => {
    const disallowedRes = await request(app)
      .post("/api/v1/rooms")
      .set("Origin", "https://evil.example")
      .send({});

    expect(disallowedRes.status).toBe(403);
    expect(disallowedRes.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.FORBIDDEN,
        message: "Origin not allowed",
      },
    });

    const allowedRes = await request(app)
      .post("/api/v1/rooms/unknown")
      .set("Origin", "http://localhost:3000")
      .send({});

    expect(allowedRes.status).toBe(404);
    expect(allowedRes.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(allowedRes.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("parses and validates room-service env configuration cleanly", () => {
    expect(parseTrustProxy(undefined, "development")).toBe(false);
    expect(parseTrustProxy(undefined, "production")).toBe(1);
    expect(parseTrustProxy("0", "production")).toBe(false);
    expect(parseTrustProxy("true", "development")).toBe(true);
    expect(parseTrustProxy("2", "development")).toBe(2);
    expect(parseTrustProxy("loopback", "development")).toBe("loopback");

    const parsed = getEnv({
      NODE_ENV: "production",
      PORT: "4002",
      DATABASE_URL: "postgres://user:pass@localhost:5432/hotel",
      REDIS_URL: "redis://localhost:6379",
      JWT_ACCESS_SECRET: "a-very-long-secret-for-env-parsing",
      INTERNAL_KEY: "internal-test-key-123456",
      S3_ACCESS_KEY: "prod-s3-access-key",
      S3_SECRET_KEY: "prod-s3-secret-key",
    });

    expect(parsed.port).toBe(4002);
    expect(parsed.trustProxy).toBe(1);
    expect(parsed.BOOKING_SERVICE_URL).toBe("http://127.0.0.1:3003");
    expect(parsed.IMAGE_BASE_URL).toBe("/images");
    expect(() => getEnv({ NODE_ENV: "development" })).toThrow();
  });

  it("reports degraded status on GET /health when db or redis is down", async () => {
    type AppOpts = NonNullable<Parameters<typeof createApp>[0]>;
    const degradedApp = createApp({
      db: { query: jest.fn().mockResolvedValue({ rows: [] }) } as unknown as AppOpts["db"],
      redis: { ping: jest.fn().mockRejectedValue(new Error("redis down")) } as unknown as AppOpts["redis"],
      logger,
    });
    const res = await request(degradedApp).get("/health");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: "degraded", checks: { db: "ok", redis: "down" } });
  });
});
