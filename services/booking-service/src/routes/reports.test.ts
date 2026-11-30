/**
 * Integration tests for GET /api/v1/bookings/reports/sales
 * and GET /api/v1/bookings/reports/occupancy (admin only).
 *
 * user_id range: 99000–99999 (exclusive to this test file).
 * room_id range: 7001–7099.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createLogger, createPool } from "@hotel/service-kit";
import type { Role } from "@hotel/shared";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";

const TEST_ACCESS_SECRET = "booking-reports-test-secret-9900";
const TEST_INTERNAL_KEY = "booking-reports-internal-key-9900";
const ROOM_COUNT_STUB = 10;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function loadDatabaseUrl(): string {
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
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIndex = trimmed.indexOf("=");
        if (eqIndex <= 0) continue;
        const key = trimmed.slice(0, eqIndex).trim();
        let value = trimmed.slice(eqIndex + 1).trim();
        if (
          ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) &&
          value.length >= 2
        ) {
          value = value.slice(1, -1);
        }
        if (key === "DATABASE_URL" && value) return value;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error("DATABASE_URL is required to run reports tests");
}

function signJwt(options: { id?: number; role?: Role; name?: string } = {}): string {
  const role = options.role ?? "admin";
  const id = options.id ?? 99001;
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + 900;
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id,
      role,
      name: options.name ?? "Admin User",
      email: `admin-${id}@example.com`,
      iat: nowSec,
      exp,
    }),
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

/** Returns a date string offset by `offsetDays` from today (UTC). */
function dateOffset(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Stub room-service – only /internal/rooms/count is needed for reports.
// ---------------------------------------------------------------------------

function startRoomStub(activeRooms: number): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/internal/rooms/count" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, data: { activeRooms } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
    server.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("GET /api/v1/bookings/reports/* (admin only)", () => {
  let pool: Pool;
  let roomStub: { server: http.Server; url: string };
  let app: ReturnType<typeof createApp>;

  // IDs inserted in this test suite (cleaned up in afterAll).
  const insertedBookingIds: number[] = [];

  /**
   * Insert a confirmed booking for a given room and check-in date.
   * Returns the generated booking id.
   */
  async function insertConfirmedBooking(
    roomId: number,
    checkIn: string,
    checkOut: string,
    totalPrice: number,
  ): Promise<number> {
    const userId = 99001 + (roomId % 50);
    const roomNumber = `RTEST-${roomId}`;
    const result = await pool.query<{ id: number }>(
      `INSERT INTO bookings.bookings
         (user_id, guest_name, room_id, room_number, room_type,
          check_in, check_out, guests, nights, subtotal, tax_amount, total_price,
          status, expires_at, idempotency_key)
       VALUES
         ($1, 'Reports Test Guest', $2, $3, 'Single',
          $4::date, $5::date, 1,
          ($5::date - $4::date),
          $6, 0, $6,
          'confirmed', NULL, gen_random_uuid())
       RETURNING id`,
      [userId, roomId, roomNumber, checkIn, checkOut, totalPrice],
    );
    const id = result.rows[0]!.id;
    insertedBookingIds.push(id);
    return id;
  }

  beforeAll(async () => {
    pool = createPool(loadDatabaseUrl(), "bookings");
    roomStub = await startRoomStub(ROOM_COUNT_STUB);

    app = createApp({
      db: pool,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      internalKey: TEST_INTERNAL_KEY,
      roomServiceUrl: roomStub.url,
      paymentWebhookSecret: "reports-test-webhook-secret",
      logger: createLogger("booking-reports-test", { level: "silent" }),
    });

    // Seed in an isolated 2021 window so seeded dev bookings around today do not interfere.
    // 2 confirmed bookings on 2021-05-11, 1 on 2021-05-12.
    await insertConfirmedBooking(7001, "2021-05-11", "2021-05-12", 10000);
    await insertConfirmedBooking(7002, "2021-05-11", "2021-05-12", 20000);
    await insertConfirmedBooking(7003, "2021-05-12", "2021-05-13", 15000);

    // Cancelled booking on 2021-05-11 – must not count in revenue.
    const userId = 99099;
    const cancelledResult = await pool.query<{ id: number }>(
      `INSERT INTO bookings.bookings
         (user_id, guest_name, room_id, room_number, room_type,
          check_in, check_out, guests, nights, subtotal, tax_amount, total_price,
          status, expires_at, idempotency_key)
       VALUES
         ($1, 'Cancelled Guest', 7004, 'RTEST-7004', 'Single',
          '2021-05-11'::date, '2021-05-12'::date, 1, 1, 50000, 0, 50000,
          'cancelled', NULL, gen_random_uuid())
       RETURNING id`,
      [userId],
    );
    insertedBookingIds.push(cancelledResult.rows[0]!.id);

    // Pending booking on 2021-05-13 – must not count.
    const pendingResult = await pool.query<{ id: number }>(
      `INSERT INTO bookings.bookings
         (user_id, guest_name, room_id, room_number, room_type,
          check_in, check_out, guests, nights, subtotal, tax_amount, total_price,
          status, expires_at, idempotency_key)
       VALUES
         ($1, 'Pending Guest', 7005, 'RTEST-7005', 'Single',
          '2021-05-13'::date, '2021-05-14'::date, 1, 1, 60000, 0, 60000,
          'pending', NOW() + interval '15 minutes', gen_random_uuid())
       RETURNING id`,
      [userId],
    );
    insertedBookingIds.push(pendingResult.rows[0]!.id);
  });

  afterAll(async () => {
    if (insertedBookingIds.length > 0) {
      await pool
        .query(`DELETE FROM bookings.payments WHERE booking_id = ANY($1::int[])`, [
          insertedBookingIds,
        ])
        .catch(() => {});
      await pool
        .query(`DELETE FROM bookings.bookings WHERE id = ANY($1::int[])`, [insertedBookingIds])
        .catch(() => {});
    }
    // Also sweep by user_id range as a safety net.
    await pool
      .query("DELETE FROM bookings.bookings WHERE user_id BETWEEN 99000 AND 99999")
      .catch(() => {});
    await pool.end().catch(() => {});
    await new Promise<void>((resolve) => roomStub.server.close(() => resolve()));
    // Allow any open handles to settle.
    const closeAll = (pool as unknown as { closeAllConnections?: () => void }).closeAllConnections;
    if (typeof closeAll === "function") closeAll();
  });

  // -------------------------------------------------------------------------
  // Auth / role checks
  // -------------------------------------------------------------------------

  it("401 when not authenticated – sales", async () => {
    const from = dateOffset(-6);
    const to = dateOffset(-3);
    const res = await request(app)
      .get(`/api/v1/bookings/reports/sales?from=${from}&to=${to}`)
      .expect(401);
    expect(res.body.success).toBe(false);
  });

  it("401 when not authenticated – occupancy", async () => {
    const from = dateOffset(-6);
    const to = dateOffset(-3);
    const res = await request(app)
      .get(`/api/v1/bookings/reports/occupancy?from=${from}&to=${to}`)
      .expect(401);
    expect(res.body.success).toBe(false);
  });

  it("403 for staff – sales", async () => {
    const from = dateOffset(-6);
    const to = dateOffset(-3);
    const token = signJwt({ role: "staff", id: 99002 });
    const res = await request(app)
      .get(`/api/v1/bookings/reports/sales?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(403);
    expect(res.body.success).toBe(false);
  });

  it("403 for guest – occupancy", async () => {
    const from = dateOffset(-6);
    const to = dateOffset(-3);
    const token = signJwt({ role: "guest", id: 99003 });
    const res = await request(app)
      .get(`/api/v1/bookings/reports/occupancy?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(403);
    expect(res.body.success).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Validation – 422
  // -------------------------------------------------------------------------

  it("422 when from is missing", async () => {
    const token = signJwt({ role: "admin" });
    const to = dateOffset(-1);
    const res = await request(app)
      .get(`/api/v1/bookings/reports/sales?to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(422);
    expect(res.body.success).toBe(false);
  });

  it("422 when to is before from", async () => {
    const token = signJwt({ role: "admin" });
    const from = dateOffset(-3);
    const to = dateOffset(-6);
    const res = await request(app)
      .get(`/api/v1/bookings/reports/sales?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(422);
    expect(res.body.success).toBe(false);
  });

  it("422 when range exceeds 92 days – sales", async () => {
    const token = signJwt({ role: "admin" });
    const from = dateOffset(-95);
    const to = dateOffset(0);
    const res = await request(app)
      .get(`/api/v1/bookings/reports/sales?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(422);
    expect(res.body.success).toBe(false);
  });

  it("422 when range exceeds 92 days – occupancy", async () => {
    const token = signJwt({ role: "admin" });
    const from = dateOffset(-100);
    const to = dateOffset(0);
    const res = await request(app)
      .get(`/api/v1/bookings/reports/occupancy?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(422);
    expect(res.body.success).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Sales report – success
  // -------------------------------------------------------------------------

  it("200 sales report – correct totals and structure", async () => {
    const token = signJwt({ role: "admin" });
    const from = "2021-05-10";
    const to = "2021-05-13";

    const res = await request(app)
      .get(`/api/v1/bookings/reports/sales?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    const data = res.body.data as {
      from: string;
      to: string;
      totalRevenue: number;
      bookingCount: number;
      daily: Array<{ date: string; revenue: number; bookings: number }>;
    };

    expect(data.from).toBe(from);
    expect(data.to).toBe(to);

    // 2 confirmed bookings on 2021-05-11 (10000 + 20000) + 1 on 2021-05-12 (15000)
    // Cancelled and pending bookings must NOT be counted.
    expect(data.totalRevenue).toBe(45000);
    expect(data.bookingCount).toBe(3);

    expect(data.daily).toEqual([
      { date: "2021-05-10", revenue: 0, bookings: 0 },
      { date: "2021-05-11", revenue: 30000, bookings: 2 },
      { date: "2021-05-12", revenue: 15000, bookings: 1 },
      { date: "2021-05-13", revenue: 0, bookings: 0 },
    ]);
  });

  it("200 sales report – zero rows for days with no bookings", async () => {
    const token = signJwt({ role: "admin" });
    const from = "2021-06-01";
    const to = "2021-06-04";

    const res = await request(app)
      .get(`/api/v1/bookings/reports/sales?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    const data = res.body.data as {
      totalRevenue: number;
      bookingCount: number;
      daily: Array<{ date: string; revenue: number; bookings: number }>;
    };

    expect(data.totalRevenue).toBe(0);
    expect(data.bookingCount).toBe(0);
    expect(data.daily).toHaveLength(4);
    for (const row of data.daily) {
      expect(row.revenue).toBe(0);
      expect(row.bookings).toBe(0);
    }
  });

  // -------------------------------------------------------------------------
  // Occupancy report – success
  // -------------------------------------------------------------------------

  it("200 occupancy report – correct structure and room-nights", async () => {
    const token = signJwt({ role: "admin" });
    const from = "2021-05-10";
    const to = "2021-05-13";

    const res = await request(app)
      .get(`/api/v1/bookings/reports/occupancy?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    const data = res.body.data as {
      from: string;
      to: string;
      occupancyRate: number;
      roomNights: number;
      availableRoomNights: number;
      daily: Array<{ date: string; occupiedRooms: number; rate: number }>;
    };

    expect(data.from).toBe(from);
    expect(data.to).toBe(to);
    expect(data.roomNights).toBe(3);
    expect(data.availableRoomNights).toBe(40);
    expect(data.occupancyRate).toBe(7.5);
    expect(data.daily).toEqual([
      { date: "2021-05-10", occupiedRooms: 0, rate: 0 },
      { date: "2021-05-11", occupiedRooms: 2, rate: 20 },
      { date: "2021-05-12", occupiedRooms: 1, rate: 10 },
      { date: "2021-05-13", occupiedRooms: 0, rate: 0 },
    ]);
  });

  it("200 occupancy report – zero when no bookings in range", async () => {
    const token = signJwt({ role: "admin" });
    const from = "2021-06-01";
    const to = "2021-06-04";

    const res = await request(app)
      .get(`/api/v1/bookings/reports/occupancy?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`)
      .expect(200);

    expect(res.body.success).toBe(true);
    const data = res.body.data as {
      occupancyRate: number;
      roomNights: number;
    };
    expect(data.roomNights).toBe(0);
    expect(data.occupancyRate).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Route ordering guard – /reports/* must not be shadowed by /:id
  // -------------------------------------------------------------------------

  it("/reports/sales route is not shadowed by /:id (not 404)", async () => {
    const token = signJwt({ role: "admin" });
    const from = dateOffset(-1);
    const to = dateOffset(0);
    // If routing was broken, 'sales' would be treated as an id param and return 422 or 404.
    const res = await request(app)
      .get(`/api/v1/bookings/reports/sales?from=${from}&to=${to}`)
      .set("Cookie", `access_token=${token}`);
    expect(res.status).not.toBe(404);
    expect(res.body.success).toBe(true);
  });
});
