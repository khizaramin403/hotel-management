import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger, createPool, createRedis } from "@hotel/service-kit";
import { ERROR_CODE, roomDetailSchema, roomSchema, type Role } from "@hotel/shared";
import type Redis from "ioredis";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../app";
import { roomModel } from "../models/roomModel";
import { invalidateRooms } from "../services/cache";

const TEST_ACCESS_SECRET = "admin-internal-test-access-secret-123";
const TEST_INTERNAL_KEY = "test-internal-service-key-987654";

function loadEnvValues(): { databaseUrl: string; redisUrl: string } {
  let databaseUrl = process.env.DATABASE_URL?.trim();
  let redisUrl = process.env.REDIS_URL?.trim();

  if (!databaseUrl || !redisUrl) {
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
          if (key === "DATABASE_URL" && !databaseUrl && value) {
            databaseUrl = value;
          }
          if (key === "REDIS_URL" && !redisUrl && value) {
            redisUrl = value;
          }
        }
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }

  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run room-service admin/internal tests");
  }

  return {
    databaseUrl,
    redisUrl: redisUrl || "redis://localhost:6379",
  };
}

function signTestAccessJwt(role: Role, expiresInSeconds = 900): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id: role === "admin" ? 9201 : role === "staff" ? 9202 : 9203,
      role,
      name: `${role} tester`,
      email: `${role}-admin-test@example.com`,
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

describe("Admin room write routes and internal room routes", () => {
  let pool: Pool;
  let redis: Redis;
  let app: ReturnType<typeof createApp>;
  const cachePrefix = `rooms-write-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}:`;

  beforeAll(() => {
    const { databaseUrl, redisUrl } = loadEnvValues();
    pool = createPool(databaseUrl, "rooms");
    redis = createRedis(redisUrl);
    const logger = createLogger("room-service-admin-test", { level: "silent", pretty: false });
    app = createApp({
      db: pool,
      redis,
      cachePrefix,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      logger,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      internalKey: TEST_INTERNAL_KEY,
      isProduction: false,
    });
  });

  beforeEach(async () => {
    await invalidateRooms(redis, { prefix: cachePrefix });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await pool.query("DELETE FROM rooms.rooms WHERE number LIKE 'RADMIN-%'");
    await invalidateRooms(redis, { prefix: cachePrefix });
  });

  afterAll(async () => {
    await pool.query("DELETE FROM rooms.rooms WHERE number LIKE 'RADMIN-%'");
    await invalidateRooms(redis, { prefix: cachePrefix });
    await Promise.all([pool.end(), redis.quit()]);
  });

  it("rejects unauthenticated callers (401) and non-admin callers (403) on POST, PATCH, and DELETE /rooms", async () => {
    const validPayload = {
      number: "RADMIN-AUTH-1",
      type: "Single",
      pricePerNight: 6500,
      capacity: 1,
      facilities: ["Wi-Fi"],
      description: "Auth test room",
    };

    const unauthPost = await request(app).post("/api/v1/rooms").send(validPayload);
    expect(unauthPost.status).toBe(401);
    expect(unauthPost.body.error.code).toBe(ERROR_CODE.UNAUTHENTICATED);

    const expiredPost = await request(app)
      .post("/api/v1/rooms")
      .set("Cookie", `access_token=${signTestAccessJwt("admin", -60)}`)
      .send(validPayload);
    expect(expiredPost.status).toBe(401);
    expect(expiredPost.body.error.code).toBe(ERROR_CODE.TOKEN_EXPIRED);

    const unauthPatch = await request(app).patch("/api/v1/rooms/1").send({ pricePerNight: 7000 });
    expect(unauthPatch.status).toBe(401);

    const unauthDelete = await request(app).delete("/api/v1/rooms/1");
    expect(unauthDelete.status).toBe(401);

    for (const role of ["guest", "staff"] as const) {
      const token = signTestAccessJwt(role);

      const postRes = await request(app)
        .post("/api/v1/rooms")
        .set("Cookie", `access_token=${token}`)
        .send(validPayload);
      expect(postRes.status).toBe(403);
      expect(postRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

      const patchRes = await request(app)
        .patch("/api/v1/rooms/1")
        .set("Cookie", `access_token=${token}`)
        .send({ pricePerNight: 7000 });
      expect(patchRes.status).toBe(403);
      expect(patchRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);

      const deleteRes = await request(app)
        .delete("/api/v1/rooms/1")
        .set("Cookie", `access_token=${token}`);
      expect(deleteRes.status).toBe(403);
      expect(deleteRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    }
  });

  it("creates, updates, and soft-deletes rooms while invalidating cached reads after every write", async () => {
    const adminToken = signTestAccessJwt("admin");

    // Warm public list cache first.
    const warm1 = await request(app).get("/api/v1/rooms?q=RADMIN-");
    const warm2 = await request(app).get("/api/v1/rooms?q=RADMIN-");
    expect(warm1.headers["x-cache"]).toBe("MISS");
    expect(warm2.headers["x-cache"]).toBe("HIT");
    expect(warm2.body.data).toEqual([]);

    // POST /rooms -> 201 and invalidates cache.
    const createRes = await request(app)
      .post("/api/v1/rooms")
      .set("Cookie", `access_token=${adminToken}`)
      .send({
        number: " RADMIN-101 ",
        type: "Deluxe",
        pricePerNight: 16500,
        capacity: 3,
        facilities: ["Wi-Fi", "Balcony"],
        description: "Created by admin endpoint",
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.success).toBe(true);
    expect(roomDetailSchema.safeParse(createRes.body.data).success).toBe(true);
    expect(createRes.body.data).toMatchObject({
      number: "RADMIN-101",
      type: "Deluxe",
      pricePerNight: 16500,
      capacity: 3,
      facilities: ["Wi-Fi", "Balcony"],
      description: "Created by admin endpoint",
      isActive: true,
      coverImage: null,
      images: [],
    });

    const createdId = createRes.body.data.id as number;

    const listAfterCreate = await request(app).get("/api/v1/rooms?q=RADMIN-");
    expect(listAfterCreate.headers["x-cache"]).toBe("MISS");
    expect(listAfterCreate.body.data.map((r: { id: number }) => r.id)).toContain(createdId);

    // Warm public detail cache before PATCH.
    const detailWarm1 = await request(app).get(`/api/v1/rooms/${createdId}`);
    const detailWarm2 = await request(app).get(`/api/v1/rooms/${createdId}`);
    expect(detailWarm1.headers["x-cache"]).toBe("MISS");
    expect(detailWarm2.headers["x-cache"]).toBe("HIT");

    // PATCH /rooms/:id (including keeping same number) -> 200 and invalidates cache.
    const patchRes = await request(app)
      .patch(`/api/v1/rooms/${createdId}`)
      .set("Cookie", `access_token=${adminToken}`)
      .send({
        number: "RADMIN-101",
        pricePerNight: 18000,
        capacity: 4,
      });

    expect(patchRes.status).toBe(200);
    expect(patchRes.body.success).toBe(true);
    expect(roomDetailSchema.safeParse(patchRes.body.data).success).toBe(true);
    expect(patchRes.body.data.pricePerNight).toBe(18000);
    expect(patchRes.body.data.capacity).toBe(4);

    const detailAfterPatch = await request(app).get(`/api/v1/rooms/${createdId}`);
    expect(detailAfterPatch.headers["x-cache"]).toBe("MISS");
    expect(detailAfterPatch.body.data.pricePerNight).toBe(18000);

    // Warm list & detail caches again before DELETE.
    expect((await request(app).get(`/api/v1/rooms/${createdId}`)).headers["x-cache"]).toBe("HIT");
    expect((await request(app).get("/api/v1/rooms?q=RADMIN-")).headers["x-cache"]).toBe("MISS");
    expect((await request(app).get("/api/v1/rooms?q=RADMIN-")).headers["x-cache"]).toBe("HIT");

    // DELETE /rooms/:id -> 204 soft delete and invalidates cache.
    const deleteRes = await request(app)
      .delete(`/api/v1/rooms/${createdId}`)
      .set("Cookie", `access_token=${adminToken}`);

    expect(deleteRes.status).toBe(204);
    expect(deleteRes.text).toBe("");

    const detailAfterDelete = await request(app).get(`/api/v1/rooms/${createdId}`);
    expect(detailAfterDelete.status).toBe(404);

    const listAfterDelete = await request(app).get("/api/v1/rooms?q=RADMIN-");
    expect(listAfterDelete.headers["x-cache"]).toBe("MISS");
    expect(listAfterDelete.body.data).toEqual([]);

    const adminInactiveList = await request(app)
      .get("/api/v1/rooms?q=RADMIN-&includeInactive=true&isActive=false")
      .set("Cookie", `access_token=${adminToken}`);
    expect(adminInactiveList.status).toBe(200);
    expect(adminInactiveList.body.data.map((r: { id: number }) => r.id)).toEqual([createdId]);
  });

  it("returns 409 ROOM_NUMBER_TAKEN, 404 NOT_FOUND, and 422 VALIDATION_ERROR appropriately", async () => {
    const adminToken = signTestAccessJwt("admin");

    const roomA = await roomModel.create(pool, {
      number: "RADMIN-DUP-A",
      type: "Single",
      pricePerNight: 6000,
      capacity: 1,
      facilities: ["Wi-Fi"],
      description: "First room",
    });
    const roomB = await roomModel.create(pool, {
      number: "RADMIN-DUP-B",
      type: "Double",
      pricePerNight: 9500,
      capacity: 2,
      facilities: ["Wi-Fi"],
      description: "Second room",
    });

    const dupCreateRes = await request(app)
      .post("/api/v1/rooms")
      .set("Cookie", `access_token=${adminToken}`)
      .send({
        number: "RADMIN-DUP-A",
        type: "Single",
        pricePerNight: 7000,
        capacity: 1,
        facilities: ["Wi-Fi"],
        description: "Duplicate room number",
      });
    expect(dupCreateRes.status).toBe(409);
    expect(dupCreateRes.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODE.ROOM_NUMBER_TAKEN,
        message: "A room with this number already exists",
      },
    });

    const dupPatchRes = await request(app)
      .patch(`/api/v1/rooms/${roomB.id}`)
      .set("Cookie", `access_token=${adminToken}`)
      .send({ number: "RADMIN-DUP-A" });
    expect(dupPatchRes.status).toBe(409);
    expect(dupPatchRes.body.error.code).toBe(ERROR_CODE.ROOM_NUMBER_TAKEN);

    // Handles concurrent unique violation from Postgres cleanly.
    const uniqueViolation = Object.assign(new Error("duplicate key"), { code: "23505" });
    jest.spyOn(roomModel, "findByNumber").mockResolvedValueOnce(null);
    jest.spyOn(roomModel, "create").mockRejectedValueOnce(uniqueViolation);
    const raceCreateRes = await request(app)
      .post("/api/v1/rooms")
      .set("Cookie", `access_token=${adminToken}`)
      .send({
        number: "RADMIN-RACE",
        type: "Single",
        pricePerNight: 7000,
        capacity: 1,
        facilities: ["Wi-Fi"],
        description: "Concurrent duplicate",
      });
    expect(raceCreateRes.status).toBe(409);
    expect(raceCreateRes.body.error.code).toBe(ERROR_CODE.ROOM_NUMBER_TAKEN);

    // 404 on unknown room id for PATCH and DELETE.
    const missingPatchRes = await request(app)
      .patch("/api/v1/rooms/999999999")
      .set("Cookie", `access_token=${adminToken}`)
      .send({ pricePerNight: 8000 });
    expect(missingPatchRes.status).toBe(404);
    expect(missingPatchRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    const missingDeleteRes = await request(app)
      .delete("/api/v1/rooms/999999999")
      .set("Cookie", `access_token=${adminToken}`);
    expect(missingDeleteRes.status).toBe(404);
    expect(missingDeleteRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    // 422 validation errors for POST, PATCH, DELETE.
    const badCreateRes = await request(app)
      .post("/api/v1/rooms")
      .set("Cookie", `access_token=${adminToken}`)
      .send({
        number: "",
        type: "Penthouse",
        pricePerNight: 0,
        capacity: 0,
        facilities: [""],
        description: "",
      });
    expect(badCreateRes.status).toBe(422);
    expect(badCreateRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(badCreateRes.body.error.details.length).toBeGreaterThanOrEqual(4);

    const overCapCreateRes = await request(app)
      .post("/api/v1/rooms")
      .set("Cookie", `access_token=${adminToken}`)
      .send({
        number: "RADMIN-OVERCAP",
        type: "Family",
        pricePerNight: 22000,
        capacity: 9,
        facilities: ["Wi-Fi"],
        description: "Too large capacity",
      });
    expect(overCapCreateRes.status).toBe(422);
    expect(overCapCreateRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
    expect(overCapCreateRes.body.error.details[0]?.field).toBe("capacity");

    const badPatchIdRes = await request(app)
      .patch("/api/v1/rooms/not-an-id")
      .set("Cookie", `access_token=${adminToken}`)
      .send({ pricePerNight: 8000 });
    expect(badPatchIdRes.status).toBe(422);
    expect(badPatchIdRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    const badPatchBodyRes = await request(app)
      .patch(`/api/v1/rooms/${roomA.id}`)
      .set("Cookie", `access_token=${adminToken}`)
      .send({ capacity: 9 });
    expect(badPatchBodyRes.status).toBe(422);
    expect(badPatchBodyRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    const badDeleteIdRes = await request(app)
      .delete("/api/v1/rooms/0")
      .set("Cookie", `access_token=${adminToken}`);
    expect(badDeleteIdRes.status).toBe(422);
    expect(badDeleteIdRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("protects /internal/rooms/* with x-internal-key and returns Room and { activeRooms }", async () => {
    // Missing or wrong key -> 403 FORBIDDEN.
    for (const url of ["/internal/rooms/count", "/internal/rooms/1"]) {
      const noKeyRes = await request(app).get(url);
      expect(noKeyRes.status).toBe(403);
      expect(noKeyRes.body).toEqual({
        success: false,
        error: {
          code: ERROR_CODE.FORBIDDEN,
          message: "Forbidden",
        },
      });

      const wrongKeyRes = await request(app).get(url).set("x-internal-key", "wrong-key");
      expect(wrongKeyRes.status).toBe(403);
      expect(wrongKeyRes.body.error.code).toBe(ERROR_CODE.FORBIDDEN);
    }

    const countBeforeRes = await request(app)
      .get("/internal/rooms/count")
      .set("x-internal-key", TEST_INTERNAL_KEY);
    expect(countBeforeRes.status).toBe(200);
    expect(countBeforeRes.body.success).toBe(true);
    expect(countBeforeRes.body.data.activeRooms).toBeGreaterThanOrEqual(12);
    const baseCount = countBeforeRes.body.data.activeRooms as number;

    const created = await roomModel.create(pool, {
      number: "RADMIN-INTERNAL-1",
      type: "Suite",
      pricePerNight: 25000,
      capacity: 3,
      facilities: ["Wi-Fi", "Bathtub"],
      description: "Internal lookup room",
    });

    const countAfterCreate = await request(app)
      .get("/internal/rooms/count")
      .set("x-internal-key", TEST_INTERNAL_KEY);
    expect(countAfterCreate.status).toBe(200);
    expect(countAfterCreate.body.data.activeRooms).toBe(baseCount + 1);

    const roomRes = await request(app)
      .get(`/internal/rooms/${created.id}`)
      .set("x-internal-key", TEST_INTERNAL_KEY);
    expect(roomRes.status).toBe(200);
    expect(roomRes.body.success).toBe(true);
    expect(roomSchema.safeParse(roomRes.body.data).success).toBe(true);
    expect(roomRes.body.data).toMatchObject({
      id: created.id,
      number: "RADMIN-INTERNAL-1",
      isActive: true,
    });

    // Soft-deleting reduces activeRooms count while /internal/rooms/:id still returns the Room record with isActive=false.
    await roomModel.softDelete(pool, created.id);

    const countAfterDelete = await request(app)
      .get("/internal/rooms/count")
      .set("x-internal-key", TEST_INTERNAL_KEY);
    expect(countAfterDelete.status).toBe(200);
    expect(countAfterDelete.body.data.activeRooms).toBe(baseCount);

    const inactiveInternalRoom = await request(app)
      .get(`/internal/rooms/${created.id}`)
      .set("x-internal-key", TEST_INTERNAL_KEY);
    expect(inactiveInternalRoom.status).toBe(200);
    expect(inactiveInternalRoom.body.data.isActive).toBe(false);

    const missingInternalRes = await request(app)
      .get("/internal/rooms/999999999")
      .set("x-internal-key", TEST_INTERNAL_KEY);
    expect(missingInternalRes.status).toBe(404);
    expect(missingInternalRes.body.error.code).toBe(ERROR_CODE.NOT_FOUND);

    const invalidInternalIdRes = await request(app)
      .get("/internal/rooms/not-a-number")
      .set("x-internal-key", TEST_INTERNAL_KEY);
    expect(invalidInternalIdRes.status).toBe(422);
    expect(invalidInternalIdRes.body.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });
});
