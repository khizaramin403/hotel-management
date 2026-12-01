import { ERROR_CODE } from "@hotel/shared";
import { createLogger } from "@hotel/service-kit";
import request from "supertest";
import { createApp } from "./app";
import { getEnv, parseTrustProxy, shouldEnableDocs } from "./config/env";

describe("auth-service app scaffold", () => {
  const logger = createLogger("auth-service", { level: "silent", pretty: false });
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
    expect(res.body.service).toBe("auth-service");
    expect(typeof res.body.uptime).toBe("number");
  });

  it("returns 404 NOT_FOUND envelope for unknown routes", async () => {
    const res = await request(app)
      .get("/api/v1/auth/unknown-route")
      .set("x-request-id", "auth-req-404");

    expect(res.status).toBe(404);
    expect(res.headers["x-request-id"]).toBe("auth-req-404");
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
      .post("/api/v1/auth/login")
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
      .post("/api/v1/auth/login")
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
      .post("/api/v1/auth/unknown")
      .set("Origin", "http://localhost:3000")
      .send({});

    expect(allowedRes.status).toBe(404);
    expect(allowedRes.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(allowedRes.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("parses and validates auth-service env configuration cleanly", () => {
    expect(parseTrustProxy(undefined, "development")).toBe(false);
    expect(parseTrustProxy(undefined, "production")).toBe(1);
    expect(parseTrustProxy("0", "production")).toBe(false);
    expect(parseTrustProxy("true", "development")).toBe(true);
    expect(parseTrustProxy("2", "development")).toBe(2);
    expect(parseTrustProxy("loopback", "development")).toBe("loopback");

    expect(shouldEnableDocs(undefined, "development")).toBe(true);
    expect(shouldEnableDocs("false", "development")).toBe(false);
    expect(shouldEnableDocs(undefined, "production")).toBe(false);
    expect(shouldEnableDocs("true", "production")).toBe(true);

    const parsed = getEnv({
      NODE_ENV: "production",
      PORT: "4001",
      DATABASE_URL: "postgres://user:pass@localhost:5432/hotel",
      REDIS_URL: "redis://localhost:6379",
      JWT_ACCESS_SECRET: "a-very-long-secret-for-env-parsing",
    });

    expect(parsed.port).toBe(4001);
    expect(parsed.trustProxy).toBe(1);
    expect(parsed.enableDocs).toBe(false);
    expect(() => getEnv({ NODE_ENV: "development" })).toThrow();
  });

  it("reports degraded status on GET /health when db or redis is down", async () => {
    type AppOpts = NonNullable<Parameters<typeof createApp>[0]>;
    const healthyApp = createApp({
      db: { query: jest.fn().mockResolvedValue({ rows: [] }) } as unknown as AppOpts["db"],
      redis: {
        ping: jest.fn().mockResolvedValue("PONG"),
        call: jest.fn().mockResolvedValue("mock-sha"),
      } as unknown as AppOpts["redis"],
      logger,
    });
    const okRes = await request(healthyApp).get("/health");
    expect(okRes.status).toBe(200);
    expect(okRes.body).toMatchObject({ status: "ok", checks: { db: "ok", redis: "ok" } });

    const degradedApp = createApp({
      db: { query: jest.fn().mockRejectedValue(new Error("pg down")) } as unknown as AppOpts["db"],
      redis: {
        ping: jest.fn().mockResolvedValue("PONG"),
        call: jest.fn().mockResolvedValue("mock-sha"),
      } as unknown as AppOpts["redis"],
      logger,
    });
    const badRes = await request(degradedApp).get("/health");
    expect(badRes.status).toBe(503);
    expect(badRes.body).toMatchObject({ status: "degraded", checks: { db: "down", redis: "ok" } });
  });

  it("exposes /api/v1/auth/dev/sentry-test only outside production", async () => {
    const devApp = createApp({ isProduction: false, logger });
    const devRes = await request(devApp).get("/api/v1/auth/dev/sentry-test");
    expect(devRes.status).toBe(500);
    expect(devRes.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.INTERNAL_ERROR,
        message: "Internal server error",
      },
    });

    const prodApp = createApp({ isProduction: true, logger });
    const prodRes = await request(prodApp).get("/api/v1/auth/dev/sentry-test");
    expect(prodRes.status).toBe(404);
    expect(prodRes.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.NOT_FOUND,
        message: "Route not found",
      },
    });
  });
});
