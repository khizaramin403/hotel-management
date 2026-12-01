import { createLogger } from "@hotel/service-kit";
import { ERROR_CODE } from "@hotel/shared";
import request from "supertest";
import { createApp } from "./app";
import { getEnv, parseTrustProxy } from "./config/env";

describe("notification-service app scaffold", () => {
  const logger = createLogger("notification-service", { level: "silent", pretty: false });
  const app = createApp({
    allowedOrigins: "http://localhost:3000,http://localhost:8080",
    logger,
  });

  it("returns 200 health payload on GET /health", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).toBeTruthy();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.body.status).toBe("ok");
    expect(res.body.service).toBe("notification-service");
    expect(typeof res.body.uptime).toBe("number");
  });

  it("returns 404 NOT_FOUND envelope for unknown routes", async () => {
    const res = await request(app).get("/api/v1/notifications/unknown");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.NOT_FOUND,
        message: "Route not found",
      },
    });
  });

  it("parses notification-service env configuration with port 3005 and Mailpit defaults", () => {
    expect(parseTrustProxy(undefined, "development")).toBe(false);
    expect(parseTrustProxy(undefined, "production")).toBe(1);

    const env = getEnv({ NODE_ENV: "development" });
    expect(env.port).toBe(3005);
    expect(env.SMTP_HOST).toBe("localhost");
    expect(env.SMTP_PORT).toBe(1025);
    expect(env.SMTP_FROM).toBe("noreply@hotel.local");
  });

  it("reports degraded status on GET /health when db or redis is down", async () => {
    type AppOpts = NonNullable<Parameters<typeof createApp>[0]>;
    const degradedApp = createApp({
      db: { query: jest.fn().mockRejectedValue(new Error("pg down")) } as unknown as AppOpts["db"],
      redis: { ping: jest.fn().mockResolvedValue("PONG") } as unknown as AppOpts["redis"],
      logger,
    });
    const res = await request(degradedApp).get("/health");
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: "degraded", checks: { db: "down", redis: "ok" } });
  });
});
