import { ERROR_CODE } from "@hotel/shared";
import { createLogger } from "@hotel/service-kit";
import request from "supertest";
import { createApp } from "./app";
import { getEnv, parseTrustProxy } from "./config/env";

describe("chat-service app scaffold", () => {
  const logger = createLogger("chat-service", { level: "silent", pretty: false });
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
    expect(res.body.service).toBe("chat-service");
    expect(typeof res.body.uptime).toBe("number");
  });

  it("returns 404 NOT_FOUND envelope for unknown routes", async () => {
    const res = await request(app)
      .get("/api/v1/chat/unknown-route")
      .set("x-request-id", "chat-req-404");

    expect(res.status).toBe(404);
    expect(res.headers["x-request-id"]).toBe("chat-req-404");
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
      .post("/api/v1/chat/conversations")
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
      .post("/api/v1/chat/conversations")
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

    // The route is not mounted without a db — health always exists
    // Use GET /health which always passes; check CORS headers on a preflight-like GET
    const allowedRes = await request(app)
      .get("/health")
      .set("Origin", "http://localhost:3000");

    // health is 200 and CORS headers must be present
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(allowedRes.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("parses and validates chat-service env configuration cleanly", () => {
    expect(parseTrustProxy(undefined, "development")).toBe(false);
    expect(parseTrustProxy(undefined, "production")).toBe(1);
    expect(parseTrustProxy("0", "production")).toBe(false);
    expect(parseTrustProxy("true", "development")).toBe(true);
    expect(parseTrustProxy("2", "development")).toBe(2);
    expect(parseTrustProxy("loopback", "development")).toBe("loopback");

    const parsed = getEnv({
      NODE_ENV: "production",
      PORT: "4004",
      DATABASE_URL: "postgres://user:pass@localhost:5432/hotel",
      JWT_ACCESS_SECRET: "a-very-long-secret-for-env-parsing",
      TURN_SECRET: "prod-turn-secret-for-env-parsing",
    });

    expect(parsed.port).toBe(4004);
    expect(parsed.trustProxy).toBe(1);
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
