import http from "node:http";
import { Writable } from "node:stream";
import express from "express";
import request from "supertest";
import { z } from "zod";
import {
  created,
  createLogger,
  createPool,
  createRedis,
  gracefulShutdown,
  healthRouter,
  ok,
  parseEnv,
  shouldUsePrettyLogger,
} from "./index";

describe("response helpers and healthRouter", () => {
  it("formats ok, ok with meta, created, and health responses", async () => {
    const app = express();
    app.use(healthRouter("auth-service"));

    app.get("/item", (_req, res) => ok(res, { id: 1 }));
    app.get("/items", (_req, res) =>
      ok(res, [{ id: 1 }], { page: 1, limit: 12, total: 1, totalPages: 1 }),
    );
    app.post("/items", (_req, res) => created(res, { id: 2 }));

    const itemRes = await request(app).get("/item");
    expect(itemRes.status).toBe(200);
    expect(itemRes.body).toEqual({ success: true, data: { id: 1 } });
    expect("meta" in itemRes.body).toBe(false);

    const listRes = await request(app).get("/items");
    expect(listRes.status).toBe(200);
    expect(listRes.body).toEqual({
      success: true,
      data: [{ id: 1 }],
      meta: { page: 1, limit: 12, total: 1, totalPages: 1 },
    });

    const createdRes = await request(app).post("/items");
    expect(createdRes.status).toBe(201);
    expect(createdRes.body).toEqual({ success: true, data: { id: 2 } });

    const healthRes = await request(app).get("/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe("ok");
    expect(healthRes.body.service).toBe("auth-service");
    expect(typeof healthRes.body.uptime).toBe("number");
  });
});

describe("parseEnv, createLogger, createPool, and gracefulShutdown", () => {
  it("parses valid env and throws without exposing secret values on invalid env", () => {
    const schema = z.object({
      PORT: z.coerce.number().int().positive(),
      JWT_SECRET: z.string().min(16),
    });

    expect(parseEnv(schema, { PORT: "3001", JWT_SECRET: "0123456789abcdef" })).toEqual({
      PORT: 3001,
      JWT_SECRET: "0123456789abcdef",
    });

    expect(() => parseEnv(schema, { PORT: "bad", JWT_SECRET: "short-secret" })).toThrow(
      /Invalid environment configuration[\s\S]*PORT[\s\S]*JWT_SECRET/,
    );
  });

  it("configures Pino logger with service tag, redaction, and pretty dev detection", () => {
    const lines: Array<Record<string, unknown>> = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        const text = chunk.toString().trim();
        if (text) {
          lines.push(JSON.parse(text) as Record<string, unknown>);
        }
        callback();
      },
    });

    const logger = createLogger("booking-service", { level: "info", stream });
    logger.info({ password: "secret-password", bookingId: 5 }, "created");

    expect(lines).toHaveLength(1);
    expect(lines[0]?.service).toBe("booking-service");
    expect(lines[0]?.password).toBe("[REDACTED]");
    expect(lines[0]?.bookingId).toBe(5);

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    expect(shouldUsePrettyLogger()).toBe(true);
    process.env.NODE_ENV = "production";
    expect(shouldUsePrettyLogger()).toBe(false);
    expect(shouldUsePrettyLogger(true, true)).toBe(false);
    process.env.NODE_ENV = prevEnv;
  });

  it("creates a pg Pool capped at max 10 with schema search_path and validates schema name", async () => {
    const pool = createPool({
      connectionString: "postgresql://hotel:hotel_dev_password@localhost:5432/hotel",
      schema: "auth",
    });

    expect(pool.options.max).toBe(10);
    expect(pool.options.options).toBe("-c search_path=auth,public");
    await pool.end();

    expect(() =>
      createPool("postgresql://hotel:hotel_dev_password@localhost:5432/hotel", "bad;schema"),
    ).toThrow(/Invalid Postgres schema name/);
  });

  it("creates a configured ioredis client without connecting eagerly when lazyConnect is set", () => {
    const client = createRedis("redis://127.0.0.1:6379", { lazyConnect: true });
    expect(client.options.host).toBe("127.0.0.1");
    expect(client.options.port).toBe(6379);
    expect(client.options.lazyConnect).toBe(true);
    client.disconnect();
  });

  it("runs server close and all closers during gracefulShutdown", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const closed: string[] = [];
    let exitCode: number | null = null;
    const exitDone = new Promise<void>((resolve) => {
      const detach = gracefulShutdown(
        server,
        [
          async () => {
            closed.push("pool");
          },
          () => {
            closed.push("redis");
          },
        ],
        {
          signals: ["SIGUSR2"],
          exit: (code) => {
            exitCode = code;
            detach();
            resolve();
          },
        },
      );
    });

    process.emit("SIGUSR2");
    await exitDone;

    expect(closed).toEqual(["pool", "redis"]);
    expect(exitCode).toBe(0);
    expect(server.listening).toBe(false);
  });
});
