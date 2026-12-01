import express from "express";
import { Writable } from "node:stream";
import request from "supertest";
import { createLogger, getDefaultLogLevel, requestId } from "./index";

describe("Pino logger audit", () => {
  it("resolves default log levels per environment", () => {
    expect(getDefaultLogLevel("test")).toBe("silent");
    expect(getDefaultLogLevel("development")).toBe("debug");
    expect(getDefaultLogLevel("production")).toBe("info");
    expect(getDefaultLogLevel("staging")).toBe("info");
  });

  it("redacts cookies, authorization headers, and password fields", () => {
    const entries: Array<Record<string, unknown>> = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        const line = chunk.toString().trim();
        if (line) {
          entries.push(JSON.parse(line) as Record<string, unknown>);
        }
        cb();
      },
    });

    const logger = createLogger("audit-service", { level: "info", stream });
    logger.info(
      {
        password: "plain-password",
        authorization: "Bearer secret-jwt",
        cookie: "access_token=abc",
        cookies: { refresh_token: "xyz" },
        nested: { passwordHash: "$argon2...", newPassword: "new-password" },
        req: {
          headers: {
            authorization: "Bearer secret-jwt",
            cookie: "access_token=abc; refresh_token=xyz",
          },
        },
        res: {
          headers: {
            "set-cookie": ["access_token=abc"],
          },
        },
        userId: 42,
      },
      "audit check",
    );

    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.userId).toBe(42);
    expect(entry.password).toBe("[REDACTED]");
    expect(entry.authorization).toBe("[REDACTED]");
    expect(entry.cookie).toBe("[REDACTED]");
    expect(entry.cookies).toBe("[REDACTED]");
    expect((entry.nested as Record<string, unknown>).passwordHash).toBe("[REDACTED]");
    expect((entry.nested as Record<string, unknown>).newPassword).toBe("[REDACTED]");
    expect(((entry.req as Record<string, unknown>).headers as Record<string, unknown>).authorization).toBe(
      "[REDACTED]",
    );
    expect(((entry.req as Record<string, unknown>).headers as Record<string, unknown>).cookie).toBe(
      "[REDACTED]",
    );
    expect(((entry.res as Record<string, unknown>).headers as Record<string, unknown>)["set-cookie"]).toBe(
      "[REDACTED]",
    );
  });

  it("includes requestId automatically on every log line during an HTTP request", async () => {
    const entries: Array<Record<string, unknown>> = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        const line = chunk.toString().trim();
        if (line) {
          entries.push(JSON.parse(line) as Record<string, unknown>);
        }
        cb();
      },
    });

    const logger = createLogger("audit-service", { level: "info", stream });
    const app = express();
    app.use(requestId);
    app.get("/ping", (_req, res) => {
      logger.info({ roomId: 101 }, "deep service log");
      res.status(200).json({ ok: true });
    });

    const res = await request(app).get("/ping").set("x-request-id", "req-audit-123");
    expect(res.status).toBe(200);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.requestId).toBe("req-audit-123");
    expect(entries[0]?.roomId).toBe(101);
  });
});
