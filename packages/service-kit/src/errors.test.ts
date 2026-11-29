import { ERROR_CODE } from "@hotel/shared";
import express from "express";
import { Writable } from "node:stream";
import request from "supertest";
import {
  AppError,
  BadRequest,
  BadRequestError,
  Conflict,
  ConflictError,
  createErrorHandler,
  createLogger,
  errorHandler,
  Forbidden,
  ForbiddenError,
  NotFound,
  NotFoundError,
  notFoundHandler,
  RateLimited,
  RateLimitedError,
  requestId,
  setErrorReporter,
  Unauthenticated,
  UnauthenticatedError,
  Validation,
  ValidationError,
} from "./index";

function createMemoryLogger(): {
  logger: ReturnType<typeof createLogger>;
  entries: Array<Record<string, unknown>>;
} {
  const entries: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const text = chunk.toString().trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          entries.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      callback();
    },
  });
  return {
    logger: createLogger("test-service", { level: "info", stream }),
    entries,
  };
}

describe("AppError and subclasses", () => {
  it("maps status codes and @hotel/shared error codes consistently", () => {
    const badRequest = new BadRequest("Idempotency required", ERROR_CODE.IDEMPOTENCY_KEY_REQUIRED);
    expect(badRequest).toBeInstanceOf(AppError);
    expect(badRequest).toBeInstanceOf(BadRequestError);
    expect(badRequest.statusCode).toBe(400);
    expect(badRequest.code).toBe(ERROR_CODE.IDEMPOTENCY_KEY_REQUIRED);

    const unauth = new Unauthenticated("Expired", ERROR_CODE.TOKEN_EXPIRED);
    expect(unauth).toBeInstanceOf(UnauthenticatedError);
    expect(unauth.statusCode).toBe(401);
    expect(unauth.code).toBe(ERROR_CODE.TOKEN_EXPIRED);

    const forbidden = new Forbidden("Denied");
    expect(forbidden).toBeInstanceOf(ForbiddenError);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.code).toBe(ERROR_CODE.FORBIDDEN);

    const notFound = new NotFound("Missing room");
    expect(notFound).toBeInstanceOf(NotFoundError);
    expect(notFound.statusCode).toBe(404);
    expect(notFound.code).toBe(ERROR_CODE.NOT_FOUND);

    const conflict = new Conflict("Email taken", ERROR_CODE.EMAIL_TAKEN);
    expect(conflict).toBeInstanceOf(ConflictError);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.code).toBe(ERROR_CODE.EMAIL_TAKEN);

    const validation = new Validation([{ field: "email", message: "Invalid email" }]);
    expect(validation).toBeInstanceOf(ValidationError);
    expect(validation.statusCode).toBe(422);
    expect(validation.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(validation.details).toEqual([{ field: "email", message: "Invalid email" }]);

    const rateLimited = new RateLimited("Slow down", 45);
    expect(rateLimited).toBeInstanceOf(RateLimitedError);
    expect(rateLimited.statusCode).toBe(429);
    expect(rateLimited.code).toBe(ERROR_CODE.RATE_LIMITED);
    expect(rateLimited.retryAfterSeconds).toBe(45);
  });
});

describe("errorHandler, notFoundHandler, and requestId", () => {
  afterEach(() => {
    setErrorReporter(null);
  });

  it("returns structured error envelopes, hides internal errors, and triggers optional Sentry hook", async () => {
    const { logger, entries } = createMemoryLogger();
    const captured: Array<{ error: unknown; statusCode: number; requestId?: string }> = [];

    const app = express();
    app.use(requestId);
    app.use(express.json());

    app.get("/conflict", () => {
      throw new ConflictError("Room already booked", ERROR_CODE.ROOM_NOT_AVAILABLE);
    });
    app.get("/rate-limit", () => {
      throw new RateLimitedError("Too many login attempts", 120);
    });
    app.get("/boom", () => {
      throw new Error("SELECT * FROM secret_table failed");
    });
    app.post("/json", (req, res) => {
      res.json({ body: req.body });
    });

    app.use(notFoundHandler);
    app.use(
      createErrorHandler({
        logger,
        captureException: (err, ctx) => {
          captured.push({ error: err, statusCode: ctx.statusCode, requestId: ctx.requestId });
        },
      }),
    );

    const conflictRes = await request(app).get("/conflict");
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.headers["x-request-id"]).toBeTruthy();
    expect(conflictRes.body).toEqual({
      success: false,
      error: {
        code: "ROOM_NOT_AVAILABLE",
        message: "Room already booked",
      },
    });
    expect(captured).toHaveLength(0);

    const rateRes = await request(app).get("/rate-limit").set("x-request-id", "req-rate-1");
    expect(rateRes.status).toBe(429);
    expect(rateRes.headers["retry-after"]).toBe("120");
    expect(rateRes.headers["x-request-id"]).toBe("req-rate-1");

    const boomRes = await request(app).get("/boom").set("x-request-id", "req-boom-1");
    expect(boomRes.status).toBe(500);
    expect(boomRes.body).toEqual({
      success: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
      },
    });
    expect(JSON.stringify(boomRes.body)).not.toContain("secret_table");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.statusCode).toBe(500);
    expect(captured[0]?.requestId).toBe("req-boom-1");

    const malformedRes = await request(app)
      .post("/json")
      .set("Content-Type", "application/json")
      .send("{bad-json");
    expect(malformedRes.status).toBe(400);
    expect(malformedRes.body).toEqual({
      success: false,
      error: {
        code: "BAD_REQUEST",
        message: "Malformed JSON",
      },
    });

    const missingRes = await request(app).get("/does-not-exist");
    expect(missingRes.status).toBe(404);
    expect(missingRes.body).toEqual({
      success: false,
      error: {
        code: "NOT_FOUND",
        message: "Route not found",
      },
    });

    expect(entries.length).toBeGreaterThanOrEqual(4);
  });

  it("supports the default errorHandler with setErrorReporter", async () => {
    const reported: string[] = [];
    setErrorReporter((_err, ctx) => {
      reported.push(`${ctx.statusCode}:${ctx.code}`);
    });

    const app = express();
    app.get("/crash", () => {
      throw new Error("Unhandled failure");
    });
    app.use(errorHandler);

    const res = await request(app).get("/crash");
    expect(res.status).toBe(500);
    expect(reported).toEqual(["500:INTERNAL_ERROR"]);
  });
});
