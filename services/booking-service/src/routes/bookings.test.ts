import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createLogger, createPool, type Logger } from "@hotel/service-kit";
import { bookingSchema, ERROR_CODE, type Role, type Room } from "@hotel/shared";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { bookingModel } from "../models/bookingModel";
import { createRoomClient } from "../services/roomClient";

const TEST_ACCESS_SECRET = "booking-route-test-access-secret-123";
const TEST_INTERNAL_KEY = "booking-route-test-internal-key-123";

function loadDatabaseUrlFromRootEnv(): string {
  if (process.env.DATABASE_URL?.trim()) {
    return process.env.DATABASE_URL.trim();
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
        if (key === "DATABASE_URL" && value) {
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

  throw new Error("DATABASE_URL is required to run booking-service route tests");
}

function signTestAccessJwt(
  options: {
    id?: number;
    role?: Role;
    name?: string;
    email?: string;
    expiresInSeconds?: number;
  } = {},
): string {
  const role = options.role ?? "guest";
  const id = options.id ?? 95001;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + (options.expiresInSeconds ?? 900);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id,
      role,
      name: options.name ?? "Ayesha Guest",
      email: options.email ?? `guest-${id}@example.com`,
      iat: nowSec,
      exp,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function futureDateUtc(offsetDays: number): string {
  const date = new Date(Date.now() + offsetDays * 86_400_000);
  return date.toISOString().slice(0, 10);
}

describe("POST /api/v1/bookings", () => {
  let pool: Pool;
  let stubServer: http.Server;
  let stubBaseUrl: string;
  let app: ReturnType<typeof createApp>;
  let flakyAttemptCount = 0;

  const stubRooms = new Map<number, Room>([
    [
      9001,
      {
        id: 9001,
        number: "BTEST-201",
        type: "Deluxe",
        pricePerNight: 15005,
        capacity: 3,
        facilities: ["Wi-Fi", "Balcony"],
        description: "Stub active deluxe room",
        isActive: true,
        coverImage: null,
      },
    ],
    [
      9002,
      {
        id: 9002,
        number: "BTEST-202",
        type: "Single",
        pricePerNight: 6000,
        capacity: 1,
        facilities: ["Wi-Fi"],
        description: "Stub inactive room",
        isActive: false,
        coverImage: null,
      },
    ],
    [
      9004,
      {
        id: 9004,
        number: "BTEST-204",
        type: "Suite",
        pricePerNight: 25000,
        capacity: 4,
        facilities: ["Wi-Fi", "Bathtub"],
        description: "Stub room recovered on retry",
        isActive: true,
        coverImage: null,
      },
    ],
  ]);

  beforeAll(async () => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "bookings");

    stubServer = http.createServer((req, res) => {
      if (req.headers["x-internal-key"] !== TEST_INTERNAL_KEY) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ success: false, error: { code: "FORBIDDEN", message: "Forbidden" } }),
        );
        return;
      }

      const match = /^\/internal\/rooms\/(\d+)$/.exec(req.url ?? "");
      if (!match) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: "Not found" } }),
        );
        return;
      }

      const roomId = Number(match[1]);

      if (roomId === 9004) {
        flakyAttemptCount += 1;
        if (flakyAttemptCount === 1) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              success: false,
              error: { code: "INTERNAL_ERROR", message: "Temporary outage" },
            }),
          );
          return;
        }
      }

      if (roomId === 9005) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: false,
            error: { code: "INTERNAL_ERROR", message: "Downstream failure" },
          }),
        );
        return;
      }

      if (roomId === 9006) {
        // Never responds (simulates timeout).
        return;
      }

      const room = stubRooms.get(roomId);
      if (!room) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: false,
            error: { code: "NOT_FOUND", message: "Room not found" },
          }),
        );
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: room }));
    });

    await new Promise<void>((resolve) => {
      stubServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = stubServer.address() as AddressInfo;
    stubBaseUrl = `http://127.0.0.1:${addr.port}`;

    const logger = createLogger("booking-service-routes-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      internalKey: TEST_INTERNAL_KEY,
      roomServiceUrl: stubBaseUrl,
    });
  });

  beforeEach(() => {
    flakyAttemptCount = 0;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 95000 AND 95999");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 95000 AND 95999");
    await pool.end();
    await new Promise<void>((resolve, reject) => {
      stubServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("creates a pending booking (201), computes 10% rounded tax, and replays with 200 for the same Idempotency-Key", async () => {
    const guestToken = signTestAccessJwt({ id: 95001, role: "guest", name: "Ayesha Guest" });
    const idempotencyKey = crypto.randomUUID();
    const checkIn = futureDateUtc(10);
    const checkOut = futureDateUtc(13); // 3 nights -> subtotal 45015 -> tax round(4501.5) = 4502

    const beforeMs = Date.now();
    const res = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({
        roomId: 9001,
        checkIn,
        checkOut,
        guests: 2,
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(bookingSchema.safeParse(res.body.data).success).toBe(true);
    expect(res.body.data).toMatchObject({
      userId: 95001,
      guestName: "Ayesha Guest",
      roomId: 9001,
      roomNumber: "BTEST-201",
      roomType: "Deluxe",
      checkIn,
      checkOut,
      guests: 2,
      nights: 3,
      subtotal: 45015,
      taxAmount: 4502,
      totalPrice: 49517,
      status: "pending",
      payment: null,
    });

    const expiresAtMs = Date.parse(res.body.data.expiresAt as string);
    expect(expiresAtMs).toBeGreaterThanOrEqual(beforeMs + 14 * 60 * 1000);
    expect(expiresAtMs).toBeLessThanOrEqual(Date.now() + 16 * 60 * 1000);

    // Replay with the same user and Idempotency-Key returns 200 with the exact same booking ID.
    const replayRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", idempotencyKey.toUpperCase())
      .send({
        roomId: 9001,
        checkIn,
        checkOut,
        guests: 2,
      });

    expect(replayRes.status).toBe(200);
    expect(replayRes.body.success).toBe(true);
    expect(replayRes.body.data.id).toBe(res.body.data.id);
    expect(replayRes.body.data).toEqual(res.body.data);

    // Different guest reusing the same Idempotency-Key does NOT receive Guest A's booking.
    const guestBToken = signTestAccessJwt({ id: 95002, role: "guest", name: "Other Guest" });
    const crossUserRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestBToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({
        roomId: 9001,
        checkIn: futureDateUtc(15),
        checkOut: futureDateUtc(17),
        guests: 1,
      });

    expect(crossUserRes.status).toBe(201);
    expect(crossUserRes.body.success).toBe(true);
    expect(crossUserRes.body.data.id).not.toBe(res.body.data.id);
    expect(crossUserRes.body.data.userId).toBe(95002);
  });

  it("handles concurrent idempotent race via unique violation and returns 200", async () => {
    const guestToken = signTestAccessJwt({ id: 95002, role: "guest", name: "Race Guest" });
    const idempotencyKey = crypto.randomUUID();
    const checkIn = futureDateUtc(20);
    const checkOut = futureDateUtc(22);

    const firstRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({ roomId: 9001, checkIn, checkOut, guests: 1 });
    expect(firstRes.status).toBe(201);

    // Force initial findByIdempotencyKey check to return null once so insert hits DB unique/exclusion constraint.
    const realFind = bookingModel.findByIdempotencyKey;
    const findSpy = jest.spyOn(bookingModel, "findByIdempotencyKey");
    findSpy.mockResolvedValueOnce(null);
    findSpy.mockImplementation((db, userId, key) => realFind(db, userId, key));

    const raceRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({ roomId: 9001, checkIn, checkOut, guests: 1 });

    expect(raceRes.status).toBe(200);
    expect(raceRes.body.data.id).toBe(firstRes.body.data.id);
  });

  it("returns 409 ROOM_NOT_AVAILABLE on overlap and handles simultaneous Promise.all requests cleanly", async () => {
    const guestA = signTestAccessJwt({ id: 95001, role: "guest", name: "Guest A" });
    const guestB = signTestAccessJwt({ id: 95002, role: "guest", name: "Guest B" });

    const checkIn = futureDateUtc(30);
    const checkOut = futureDateUtc(33);

    const [resA, resB] = await Promise.all([
      request(app)
        .post("/api/v1/bookings")
        .set("Cookie", `access_token=${guestA}`)
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ roomId: 9001, checkIn, checkOut, guests: 2 }),
      request(app)
        .post("/api/v1/bookings")
        .set("Cookie", `access_token=${guestB}`)
        .set("Idempotency-Key", crypto.randomUUID())
        .send({ roomId: 9001, checkIn, checkOut, guests: 2 }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const conflictRes = resA.status === 409 ? resA : resB;
    expect(conflictRes.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.ROOM_NOT_AVAILABLE,
        message: "Room is not available for these dates",
      },
    });

    // Sequential overlapping request also returns 409 ROOM_NOT_AVAILABLE.
    const overlapRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestB}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({ roomId: 9001, checkIn: futureDateUtc(31), checkOut: futureDateUtc(34), guests: 1 });
    expect(overlapRes.status).toBe(409);
    expect(overlapRes.body.error.code).toBe(ERROR_CODE.ROOM_NOT_AVAILABLE);

    // Adjacent checkout == next checkIn succeeds with 201.
    const adjacentRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestB}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({ roomId: 9001, checkIn: checkOut, checkOut: futureDateUtc(35), guests: 1 });
    expect(adjacentRes.status).toBe(201);
  });

  it("enforces auth (401), guest-only role (403), Idempotency-Key (400/422), validation (422), and room checks (404/422)", async () => {
    const validBody = {
      roomId: 9001,
      checkIn: futureDateUtc(40),
      checkOut: futureDateUtc(42),
      guests: 2,
    };

    // Logged out -> 401
    const unauthRes = await request(app)
      .post("/api/v1/bookings")
      .set("Idempotency-Key", crypto.randomUUID())
      .send(validBody);
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    // Expired access token -> 401 TOKEN_EXPIRED
    const expiredRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${signTestAccessJwt({ role: "guest", expiresInSeconds: -60 })}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send(validBody);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe(ERROR_CODE.TOKEN_EXPIRED);

    // Staff & Admin -> 403 FORBIDDEN
    for (const role of ["staff", "admin"] as const) {
      const roleRes = await request(app)
        .post("/api/v1/bookings")
        .set("Cookie", `access_token=${signTestAccessJwt({ id: 95010, role })}`)
        .set("Idempotency-Key", crypto.randomUUID())
        .send(validBody);
      expect(roleRes.status).toBe(403);
      expect(roleRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    }

    const guestToken = signTestAccessJwt({ id: 95001, role: "guest" });

    // Missing Idempotency-Key -> 400 IDEMPOTENCY_KEY_REQUIRED
    const missingKeyRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .send(validBody);
    expect(missingKeyRes.status).toBe(400);
    expect(missingKeyRes.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.IDEMPOTENCY_KEY_REQUIRED,
        message: "Idempotency-Key header is required",
      },
    });

    // Malformed non-UUID Idempotency-Key -> 422 VALIDATION_ERROR
    const badKeyRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", "not-a-uuid")
      .send(validBody);
    expect(badKeyRes.status).toBe(422);
    expect(badKeyRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    // Past check-in date -> 422 VALIDATION_ERROR
    const pastDateRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        roomId: 9001,
        checkIn: futureDateUtc(-1),
        checkOut: futureDateUtc(2),
        guests: 2,
      });
    expect(pastDateRes.status).toBe(422);
    expect(pastDateRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(pastDateRes.body.error.details[0]?.field).toBe("checkIn");

    // Above room capacity (room 9001 has capacity 3, guests 4) -> 422 VALIDATION_ERROR
    const overCapacityRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        roomId: 9001,
        checkIn: futureDateUtc(40),
        checkOut: futureDateUtc(42),
        guests: 4,
      });
    expect(overCapacityRes.status).toBe(422);
    expect(overCapacityRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(overCapacityRes.body.error.details[0]?.field).toBe("guests");

    // Inactive room -> 404 NOT_FOUND
    const inactiveRoomRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        roomId: 9002,
        checkIn: futureDateUtc(40),
        checkOut: futureDateUtc(42),
        guests: 1,
      });
    expect(inactiveRoomRes.status).toBe(404);
    expect(inactiveRoomRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    // Missing room -> 404 NOT_FOUND
    const missingRoomRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        roomId: 9003,
        checkIn: futureDateUtc(40),
        checkOut: futureDateUtc(42),
        guests: 1,
      });
    expect(missingRoomRes.status).toBe(404);
    expect(missingRoomRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);
  });

  it("retries transient room-service failure once and returns 500 with clear log when room-service is unreachable or fails", async () => {
    const guestToken = signTestAccessJwt({ id: 95003, role: "guest", name: "Retry Guest" });

    // Room 9004 fails once with 503 then succeeds on the 1 retry.
    const retrySuccessRes = await request(app)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        roomId: 9004,
        checkIn: futureDateUtc(50),
        checkOut: futureDateUtc(52),
        guests: 2,
      });
    expect(retrySuccessRes.status).toBe(201);
    expect(flakyAttemptCount).toBe(2);

    // Room 9005 fails both attempts with 503 -> 500 INTERNAL_ERROR.
    const errorLogs: unknown[][] = [];
    const spyLogger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn((...args: unknown[]) => {
        errorLogs.push(args);
      }),
      debug: jest.fn(),
    } as unknown as Logger;

    const loggedApp = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger: spyLogger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      internalKey: TEST_INTERNAL_KEY,
      roomServiceUrl: stubBaseUrl,
    });

    const downstreamFailRes = await request(loggedApp)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        roomId: 9005,
        checkIn: futureDateUtc(50),
        checkOut: futureDateUtc(52),
        guests: 1,
      });
    expect(downstreamFailRes.status).toBe(500);
    expect(downstreamFailRes.body.error.code).toBe(ERROR_CODE.INTERNAL_ERROR);
    expect(errorLogs.length).toBeGreaterThanOrEqual(1);

    // Closed port / unreachable room-service -> 500 INTERNAL_ERROR with clear log line.
    const unreachableLogs: unknown[][] = [];
    const unreachableLogger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn((...args: unknown[]) => {
        unreachableLogs.push(args);
      }),
      debug: jest.fn(),
    } as unknown as Logger;

    const unreachableClient = createRoomClient({
      baseUrl: "http://127.0.0.1:1",
      internalKey: TEST_INTERNAL_KEY,
      timeoutMs: 100,
      maxRetries: 1,
      logger: unreachableLogger,
    });
    const unreachableApp = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger: unreachableLogger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      roomClient: unreachableClient,
    });

    const unreachableRes = await request(unreachableApp)
      .post("/api/v1/bookings")
      .set("Cookie", `access_token=${guestToken}`)
      .set("Idempotency-Key", crypto.randomUUID())
      .send({
        roomId: 9001,
        checkIn: futureDateUtc(55),
        checkOut: futureDateUtc(57),
        guests: 1,
      });
    expect(unreachableRes.status).toBe(500);
    expect(unreachableRes.body.error.code).toBe(ERROR_CODE.INTERNAL_ERROR);
    expect(
      unreachableLogs.some((args) =>
        args.some((arg) => typeof arg === "string" && arg.includes("room-service unreachable")),
      ),
    ).toBe(true);

    // Timeout on hanging room 9006 -> 500 INTERNAL_ERROR after retry.
    const timeoutClient = createRoomClient({
      baseUrl: stubBaseUrl,
      internalKey: TEST_INTERNAL_KEY,
      timeoutMs: 80,
      maxRetries: 1,
      logger: unreachableLogger,
    });
    await expect(timeoutClient.getRoomById(9006)).rejects.toMatchObject({
      statusCode: 500,
      code: ERROR_CODE.INTERNAL_ERROR,
    });
  });
});
