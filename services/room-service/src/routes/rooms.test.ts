import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool } from "@hotel/service-kit";
import {
  ERROR_CODE,
  paginationMetaSchema,
  roomDetailSchema,
  roomSchema,
  type Role,
  type Room,
} from "@hotel/shared";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { imageModel } from "../models/imageModel";
import { roomModel } from "../models/roomModel";

const TEST_ACCESS_SECRET = "rooms-route-test-access-secret-123";
const TEST_IMAGE_BASE_URL = "https://cdn.example.test/assets";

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

  throw new Error("DATABASE_URL is required to run room-service route tests");
}

function signTestAccessJwt(role: Role, expiresInSeconds = 900): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id: role === "admin" ? 9001 : role === "staff" ? 9002 : 9003,
      role,
      name: `${role} tester`,
      email: `${role}@example.com`,
      iat: nowSec,
      exp: nowSec + expiresInSeconds,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

describe("Room public read routes (GET /api/v1/rooms, GET /api/v1/rooms/:id)", () => {
  let pool: Pool;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "rooms");
    const logger = createLogger("room-service-routes-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      imageBaseUrl: TEST_IMAGE_BASE_URL,
    });
  });

  afterEach(async () => {
    await pool.query("DELETE FROM rooms.rooms WHERE number LIKE 'RTEST-%'");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM rooms.rooms WHERE number LIKE 'RTEST-%'");
    await pool.end();
  });

  it("lists active rooms with coverImage, configured imageBaseUrl, and pagination meta", async () => {
    const res = await request(app).get("/api/v1/rooms");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(paginationMetaSchema.safeParse(res.body.meta).success).toBe(true);
    expect(res.body.meta).toEqual({
      page: 1,
      limit: 12,
      total: expect.any(Number),
      totalPages: expect.any(Number),
    });
    expect(res.body.meta.total).toBeGreaterThanOrEqual(12);
    expect(res.body.data).toHaveLength(12);

    const rooms = res.body.data as Room[];
    for (const room of rooms) {
      expect(roomSchema.safeParse(room).success).toBe(true);
      expect(room.isActive).toBe(true);
    }

    expect(rooms[0]?.coverImage).toMatchObject({
      key: "rooms/room-01-1.webp",
      isCover: true,
      sortOrder: 0,
      urls: {
        sm: `${TEST_IMAGE_BASE_URL}/rooms/room-01-1.webp`,
        md: `${TEST_IMAGE_BASE_URL}/rooms/room-01-1.webp`,
        lg: `${TEST_IMAGE_BASE_URL}/rooms/room-01-1.webp`,
      },
    });
  });

  it("applies type, minPrice, maxPrice, guests, q filters and accepts checkIn/checkOut together", async () => {
    const typeRes = await request(app).get("/api/v1/rooms?type=Deluxe");
    expect(typeRes.status).toBe(200);
    expect((typeRes.body.data as Room[]).length).toBeGreaterThanOrEqual(4);
    for (const room of typeRes.body.data as Room[]) {
      expect(room.type).toBe("Deluxe");
    }

    const priceRes = await request(app).get("/api/v1/rooms?minPrice=15000&maxPrice=20000");
    expect(priceRes.status).toBe(200);
    expect((priceRes.body.data as Room[]).length).toBeGreaterThanOrEqual(5);
    for (const room of priceRes.body.data as Room[]) {
      expect(room.pricePerNight).toBeGreaterThanOrEqual(15000);
      expect(room.pricePerNight).toBeLessThanOrEqual(20000);
    }

    const guestsRes = await request(app).get("/api/v1/rooms?guests=4");
    expect(guestsRes.status).toBe(200);
    expect((guestsRes.body.data as Room[]).length).toBeGreaterThanOrEqual(3);
    for (const room of guestsRes.body.data as Room[]) {
      expect(room.capacity).toBeGreaterThanOrEqual(4);
    }

    const qRes = await request(app).get("/api/v1/rooms?q=21");
    expect(qRes.status).toBe(200);
    expect((qRes.body.data as Room[]).map((room) => room.number)).toEqual(
      expect.arrayContaining(["210", "211"]),
    );

    const datesRes = await request(app).get(
      "/api/v1/rooms?checkIn=2026-12-10&checkOut=2026-12-12&type=Suite",
    );
    expect(datesRes.status).toBe(200);
    expect((datesRes.body.data as Room[]).length).toBeGreaterThanOrEqual(2);
    for (const room of datesRes.body.data as Room[]) {
      expect(room.type).toBe("Suite");
    }
  });

  it("supports price_asc, price_desc, and number sorting plus pagination meta", async () => {
    const ascRes = await request(app).get("/api/v1/rooms?sort=price_asc&limit=50");
    expect(ascRes.status).toBe(200);
    const ascItems = ascRes.body.data as Room[];
    for (let i = 1; i < ascItems.length; i += 1) {
      expect(ascItems[i - 1]!.pricePerNight).toBeLessThanOrEqual(ascItems[i]!.pricePerNight);
    }

    const descRes = await request(app).get("/api/v1/rooms?sort=price_desc&limit=50");
    expect(descRes.status).toBe(200);
    const descItems = descRes.body.data as Room[];
    for (let i = 1; i < descItems.length; i += 1) {
      expect(descItems[i - 1]!.pricePerNight).toBeGreaterThanOrEqual(descItems[i]!.pricePerNight);
    }

    const numberRes = await request(app).get("/api/v1/rooms?sort=number&limit=50");
    expect(numberRes.status).toBe(200);
    const numberItems = numberRes.body.data as Room[];
    for (let i = 1; i < numberItems.length; i += 1) {
      expect(numberItems[i - 1]!.number <= numberItems[i]!.number).toBe(true);
    }

    const page1Res = await request(app).get("/api/v1/rooms?sort=price_asc&page=1&limit=5");
    const page2Res = await request(app).get("/api/v1/rooms?sort=price_asc&page=2&limit=5");
    expect(page1Res.status).toBe(200);
    expect(page2Res.status).toBe(200);
    expect(page1Res.body.data).toHaveLength(5);
    expect(page2Res.body.data).toHaveLength(5);
    expect(page2Res.body.meta).toEqual({
      page: 2,
      limit: 5,
      total: page1Res.body.meta.total,
      totalPages: Math.ceil(page1Res.body.meta.total / 5),
    });

    const page1Ids = new Set((page1Res.body.data as Room[]).map((room) => room.id));
    for (const room of page2Res.body.data as Room[]) {
      expect(page1Ids.has(room.id)).toBe(false);
    }

    const emptyPageRes = await request(app).get("/api/v1/rooms?page=99&limit=12");
    expect(emptyPageRes.status).toBe(200);
    expect(emptyPageRes.body.data).toEqual([]);
    expect(emptyPageRes.body.meta.page).toBe(99);
    expect(emptyPageRes.body.meta.total).toBeGreaterThanOrEqual(12);
  });

  it("hides inactive rooms from public/non-admin callers and honors includeInactive only for admin", async () => {
    const inactiveRoom = await roomModel.create(pool, {
      number: "RTEST-INACTIVE-1",
      type: "Single",
      pricePerNight: 6500,
      capacity: 1,
      facilities: ["Wi-Fi"],
      description: "Inactive room hidden from public",
    });
    await roomModel.softDelete(pool, inactiveRoom.id);

    const activeRoom = await roomModel.create(pool, {
      number: "RTEST-ACTIVE-1",
      type: "Single",
      pricePerNight: 6800,
      capacity: 1,
      facilities: ["Wi-Fi"],
      description: "Active room visible to public",
    });

    const guestToken = signTestAccessJwt("guest");
    const staffToken = signTestAccessJwt("staff");
    const adminToken = signTestAccessJwt("admin");
    const expiredAdminToken = signTestAccessJwt("admin", -60);

    for (const cookie of [
      undefined,
      `access_token=${guestToken}`,
      `access_token=${staffToken}`,
      `access_token=${expiredAdminToken}`,
      "access_token=malformed.jwt.token",
    ]) {
      const req = request(app).get("/api/v1/rooms?q=RTEST-&includeInactive=true&isActive=false");
      if (cookie) {
        req.set("Cookie", cookie);
      }
      const res = await req;
      expect(res.status).toBe(200);
      const ids = (res.body.data as Room[]).map((room) => room.id);
      expect(ids).toContain(activeRoom.id);
      expect(ids).not.toContain(inactiveRoom.id);
    }

    const adminWithoutFlagRes = await request(app)
      .get("/api/v1/rooms?q=RTEST-&isActive=false")
      .set("Cookie", `access_token=${adminToken}`);
    expect(adminWithoutFlagRes.status).toBe(200);
    expect((adminWithoutFlagRes.body.data as Room[]).map((r) => r.id)).toEqual([activeRoom.id]);

    const adminAllRes = await request(app)
      .get("/api/v1/rooms?q=RTEST-&includeInactive=true")
      .set("Cookie", `access_token=${adminToken}`);
    expect(adminAllRes.status).toBe(200);
    expect((adminAllRes.body.data as Room[]).map((r) => r.id)).toEqual(
      expect.arrayContaining([activeRoom.id, inactiveRoom.id]),
    );

    const adminInactiveOnlyRes = await request(app)
      .get("/api/v1/rooms?q=RTEST-&includeInactive=true&isActive=false")
      .set("Cookie", `access_token=${adminToken}`);
    expect(adminInactiveOnlyRes.status).toBe(200);
    expect((adminInactiveOnlyRes.body.data as Room[]).map((r) => r.id)).toEqual([inactiveRoom.id]);
  });

  it("returns RoomDetail with ordered images on GET /rooms/:id and hides inactive rooms with 404", async () => {
    const room = await roomModel.create(pool, {
      number: "RTEST-DETAIL-1",
      type: "Deluxe",
      pricePerNight: 16000,
      capacity: 2,
      facilities: ["Wi-Fi", "Balcony"],
      description: "Detail room test",
    });
    const imgFirst = await imageModel.create(pool, {
      roomId: room.id,
      key: "rooms/rtest-1.webp",
      isCover: false,
      sortOrder: 0,
    });
    const imgSecond = await imageModel.create(pool, {
      roomId: room.id,
      key: "rooms/rtest-2.webp",
      isCover: true,
      sortOrder: 1,
    });
    const imgThird = await imageModel.create(pool, {
      roomId: room.id,
      key: "rooms/rtest-3.webp",
      isCover: false,
      sortOrder: 2,
    });

    const detailRes = await request(app).get(`/api/v1/rooms/${room.id}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.success).toBe(true);
    expect(roomDetailSchema.safeParse(detailRes.body.data).success).toBe(true);
    expect(detailRes.body.data.coverImage.id).toBe(imgSecond.id);
    expect(detailRes.body.data.images.map((img: { id: number }) => img.id)).toEqual([
      imgFirst.id,
      imgSecond.id,
      imgThird.id,
    ]);
    expect(detailRes.body.data.images[0].urls).toEqual({
      sm: `${TEST_IMAGE_BASE_URL}/rooms/rtest-1.webp`,
      md: `${TEST_IMAGE_BASE_URL}/rooms/rtest-1.webp`,
      lg: `${TEST_IMAGE_BASE_URL}/rooms/rtest-1.webp`,
    });

    const missingRes = await request(app).get("/api/v1/rooms/999999999");
    expect(missingRes.status).toBe(404);
    expect(missingRes.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.NOT_FOUND,
        message: "Room not found",
      },
    });

    await roomModel.softDelete(pool, room.id);

    const guestToken = signTestAccessJwt("guest");
    const adminToken = signTestAccessJwt("admin");

    const publicInactiveRes = await request(app).get(`/api/v1/rooms/${room.id}`);
    expect(publicInactiveRes.status).toBe(404);
    expect(publicInactiveRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    const guestInactiveRes = await request(app)
      .get(`/api/v1/rooms/${room.id}`)
      .set("Cookie", `access_token=${guestToken}`);
    expect(guestInactiveRes.status).toBe(404);

    const adminInactiveRes = await request(app)
      .get(`/api/v1/rooms/${room.id}`)
      .set("Cookie", `access_token=${adminToken}`);
    expect(adminInactiveRes.status).toBe(200);
    expect(adminInactiveRes.body.data.id).toBe(room.id);
    expect(adminInactiveRes.body.data.isActive).toBe(false);
  });

  it("returns 422 VALIDATION_ERROR for bad query parameters or invalid room id param", async () => {
    const invalidQueries = [
      "/api/v1/rooms?type=Penthouse",
      "/api/v1/rooms?minPrice=-10",
      "/api/v1/rooms?minPrice=20000&maxPrice=10000",
      "/api/v1/rooms?guests=0",
      "/api/v1/rooms?guests=9",
      "/api/v1/rooms?sort=rating",
      "/api/v1/rooms?page=0",
      "/api/v1/rooms?limit=51",
      "/api/v1/rooms?checkIn=2026-12-10",
      "/api/v1/rooms?checkOut=2026-12-12",
      "/api/v1/rooms?checkIn=2026-12-10&checkOut=2026-12-10",
      "/api/v1/rooms?checkIn=2026-02-30&checkOut=2026-03-02",
      "/api/v1/rooms?checkIn=2026-12-01&checkOut=2027-01-05",
    ];

    for (const url of invalidQueries) {
      const res = await request(app).get(url);
      expect(res.status).toBe(422);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
      expect(Array.isArray(res.body.error.details)).toBe(true);
      expect(res.body.error.details.length).toBeGreaterThan(0);
    }

    for (const badIdUrl of ["/api/v1/rooms/abc", "/api/v1/rooms/0", "/api/v1/rooms/-1"]) {
      const res = await request(app).get(badIdUrl);
      expect(res.status).toBe(422);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
      expect(res.body.error.details[0]?.field).toBe("id");
    }
  });
});
