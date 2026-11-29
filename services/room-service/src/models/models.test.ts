import fs from "node:fs";
import path from "node:path";
import { createPool } from "@hotel/service-kit";
import type { Pool, PoolClient } from "pg";
import { imageModel } from "./imageModel";
import { buildImageUrls } from "./imageUrls";
import { roomModel } from "./roomModel";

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

  throw new Error("DATABASE_URL is required to run room-service model tests");
}

describe("roomModel and imageModel (transactional dev DB)", () => {
  let pool: Pool;
  let client: PoolClient | undefined;

  beforeAll(() => {
    pool = createPool(loadDatabaseUrlFromRootEnv(), "rooms");
  });

  beforeEach(async () => {
    const conn = await pool.connect();
    try {
      await conn.query("BEGIN");
      client = conn;
    } catch (err) {
      conn.release();
      throw err;
    }
  });

  afterEach(async () => {
    if (!client) {
      return;
    }
    const activeClient = client;
    client = undefined;
    try {
      await activeClient.query("ROLLBACK");
    } finally {
      activeClient.release();
    }
  });

  function getClient(): PoolClient {
    if (!client) {
      throw new Error("Transaction client is not initialized");
    }
    return client;
  }

  afterAll(async () => {
    await pool.end();
  });

  it("verifies expected schema indexes and seeded 12 rooms with 3 images each", async () => {
    const tx = getClient();

    const indexResult = await tx.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'rooms'
         AND tablename IN ('rooms', 'room_images')`,
    );
    const indexNames = new Set(indexResult.rows.map((row) => row.indexname));
    expect(indexNames.has("rooms_type_price_active_idx")).toBe(true);
    expect(indexNames.has("rooms_is_active_idx")).toBe(true);
    expect(indexNames.has("room_images_room_id_idx")).toBe(true);

    const seededNumbers = [
      "101",
      "102",
      "103",
      "104",
      "201",
      "202",
      "203",
      "204",
      "301",
      "302",
      "210",
      "211",
    ];
    const listResult = await roomModel.list(tx, { limit: 12 });
    const numbersInOrder = listResult.items.map((room) => room.number);
    expect(numbersInOrder).toEqual(seededNumbers);
    expect(listResult.meta.total).toBeGreaterThanOrEqual(12);
    expect(await roomModel.countActive(tx)).toBeGreaterThanOrEqual(12);

    const firstRoom = listResult.items[0];
    expect(firstRoom).toBeDefined();
    expect(firstRoom?.coverImage?.key).toBe("rooms/room-01-1.webp");
    expect(firstRoom?.coverImage?.isCover).toBe(true);
    expect(firstRoom?.coverImage?.urls).toEqual({
      sm: "/images/rooms/room-01-1.webp",
      md: "/images/rooms/room-01-1.webp",
      lg: "/images/rooms/room-01-1.webp",
    });

    const lastRoom = listResult.items[11];
    expect(lastRoom).toBeDefined();
    const lastDetail = await roomModel.findById(tx, lastRoom!.id);
    expect(lastDetail?.images).toHaveLength(3);
    expect(lastDetail?.images.map((img) => img.key)).toEqual([
      "rooms/room-12-1.webp",
      "rooms/room-12-2.webp",
      "rooms/room-12-3.webp",
    ]);
    expect(lastDetail?.images[0]?.isCover).toBe(true);
    expect(lastDetail?.images[1]?.isCover).toBe(false);
    expect(lastDetail?.images[2]?.isCover).toBe(false);
  });

  it("creates, finds, updates, and soft-deletes rooms cleanly", async () => {
    const tx = getClient();

    const created = await roomModel.create(tx, {
      number: "901-TX",
      type: "Suite",
      pricePerNight: 28000,
      capacity: 4,
      facilities: ["Wi-Fi", "Balcony"],
      description: "Test suite on top floor",
    });

    expect(created.id).toBeGreaterThan(0);
    expect(created.number).toBe("901-TX");
    expect(created.isActive).toBe(true);
    expect(created.coverImage).toBeNull();
    expect(created.images).toEqual([]);

    expect(await roomModel.findById(tx, created.id)).toEqual(created);
    expect(await roomModel.findSummaryById(tx, created.id)).toEqual({
      id: created.id,
      number: "901-TX",
      type: "Suite",
      pricePerNight: 28000,
      capacity: 4,
      facilities: ["Wi-Fi", "Balcony"],
      description: "Test suite on top floor",
      isActive: true,
      coverImage: null,
    });
    expect(await roomModel.findByNumber(tx, "901-TX")).not.toBeNull();

    const updated = await roomModel.update(tx, created.id, {
      pricePerNight: 29500,
      capacity: 5,
      facilities: ["Wi-Fi", "Balcony", "Bathtub"],
    });
    expect(updated?.pricePerNight).toBe(29500);
    expect(updated?.capacity).toBe(5);
    expect(updated?.facilities).toEqual(["Wi-Fi", "Balcony", "Bathtub"]);

    expect(await roomModel.update(tx, 999_999_999, { pricePerNight: 10000 })).toBeNull();

    expect(await roomModel.softDelete(tx, created.id)).toBe(true);
    expect(await roomModel.softDelete(tx, 999_999_999)).toBe(false);
    expect(await roomModel.findById(tx, created.id)).toBeNull();
    expect(await roomModel.findSummaryById(tx, created.id)).toBeNull();

    const inactiveDetail = await roomModel.findById(tx, created.id, { includeInactive: true });
    expect(inactiveDetail?.isActive).toBe(false);
  });

  it("enforces unique room number, type, price, capacity checks, and default column values", async () => {
    const tx = getClient();

    async function expectPgErrorCode(
      savepoint: string,
      fn: () => Promise<unknown>,
      code: string,
    ): Promise<void> {
      await tx.query(`SAVEPOINT ${savepoint}`);
      try {
        await expect(fn()).rejects.toMatchObject({ code });
      } finally {
        await tx.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await tx.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
    }

    await roomModel.create(tx, {
      number: "902-TX",
      type: "Single",
      pricePerNight: 5000,
      capacity: 1,
      facilities: [],
      description: "Unique check test",
    });

    await expectPgErrorCode(
      "sp_unique_number",
      () =>
        roomModel.create(tx, {
          number: "902-TX",
          type: "Double",
          pricePerNight: 8000,
          capacity: 2,
          facilities: [],
          description: "Duplicate number",
        }),
      "23505",
    );

    await expectPgErrorCode(
      "sp_bad_type",
      () =>
        tx.query(
          `INSERT INTO rooms.rooms (number, type, price_per_night, capacity, description)
           VALUES ($1, $2, $3, $4, $5)`,
          ["903-TX", "Penthouse", 15000, 2, "Bad type"],
        ),
      "23514",
    );

    await expectPgErrorCode(
      "sp_zero_price",
      () =>
        tx.query(
          `INSERT INTO rooms.rooms (number, type, price_per_night, capacity, description)
           VALUES ($1, $2, $3, $4, $5)`,
          ["904-TX", "Single", 0, 1, "Zero price"],
        ),
      "23514",
    );

    await expectPgErrorCode(
      "sp_capacity_zero",
      () =>
        tx.query(
          `INSERT INTO rooms.rooms (number, type, price_per_night, capacity, description)
           VALUES ($1, $2, $3, $4, $5)`,
          ["905A-TX", "Single", 6000, 0, "Zero capacity"],
        ),
      "23514",
    );

    await expectPgErrorCode(
      "sp_capacity_over",
      () =>
        tx.query(
          `INSERT INTO rooms.rooms (number, type, price_per_night, capacity, description)
           VALUES ($1, $2, $3, $4, $5)`,
          ["905B-TX", "Family", 20000, 9, "Over capacity"],
        ),
      "23514",
    );

    const defaultsRow = await tx.query<{ facilities: string[]; is_active: boolean }>(
      `INSERT INTO rooms.rooms (number, type, price_per_night, capacity, description)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING facilities, is_active`,
      ["906-TX", "Single", 6500, 1, "Default columns check"],
    );
    expect(defaultsRow.rows[0]?.facilities).toEqual([]);
    expect(defaultsRow.rows[0]?.is_active).toBe(true);
  });

  it("filters, sorts, excludes unavailable rooms, and paginates list queries accurately", async () => {
    const tx = getClient();

    const r1 = await roomModel.create(tx, {
      number: "910-A%",
      type: "Deluxe",
      pricePerNight: 14000,
      capacity: 3,
      facilities: ["Wi-Fi"],
      description: "Filter room 1",
    });
    const r2 = await roomModel.create(tx, {
      number: "911-B",
      type: "Deluxe",
      pricePerNight: 19000,
      capacity: 4,
      facilities: ["Wi-Fi"],
      description: "Filter room 2",
    });
    const r3 = await roomModel.create(tx, {
      number: "912-C",
      type: "Deluxe",
      pricePerNight: 17000,
      capacity: 2,
      facilities: ["Wi-Fi"],
      description: "Inactive filter room",
    });
    await roomModel.softDelete(tx, r3.id);

    const activeFiltered = await roomModel.list(tx, {
      type: "Deluxe",
      minPrice: 14000,
      maxPrice: 19500,
      guests: 3,
      sort: "price_desc",
      excludeRoomIds: [r1.id],
      page: 1,
      limit: 5,
    });
    expect(activeFiltered.items.some((item) => item.id === r2.id)).toBe(true);
    expect(activeFiltered.items.some((item) => item.id === r1.id)).toBe(false);
    expect(activeFiltered.items.some((item) => item.id === r3.id)).toBe(false);

    for (let i = 1; i < activeFiltered.items.length; i += 1) {
      expect(activeFiltered.items[i - 1]!.pricePerNight).toBeGreaterThanOrEqual(
        activeFiltered.items[i]!.pricePerNight,
      );
    }

    const literalLikeSearch = await roomModel.list(tx, { q: "910-a%" });
    expect(literalLikeSearch.items.map((item) => item.id)).toEqual([r1.id]);

    const inactiveOnly = await roomModel.list(tx, {
      q: "912-C",
      includeInactive: true,
      isActive: false,
    });
    expect(inactiveOnly.items.map((item) => item.id)).toEqual([r3.id]);

    const cappedLimit = await roomModel.list(tx, { page: 1, limit: 200 });
    expect(cappedLimit.meta.limit).toBe(50);

    const sortedAsc = await roomModel.list(tx, { sort: "price_asc", limit: 12 });
    for (let i = 1; i < sortedAsc.items.length; i += 1) {
      expect(sortedAsc.items[i - 1]!.pricePerNight).toBeLessThanOrEqual(
        sortedAsc.items[i]!.pricePerNight,
      );
    }

    const sortedByNumber = await roomModel.list(tx, { sort: "number", limit: 12 });
    expect(sortedByNumber.items.map((item) => item.number).slice(0, 10)).toEqual([
      "101",
      "102",
      "103",
      "104",
      "201",
      "202",
      "203",
      "204",
      "210",
      "211",
    ]);

    const explainRes = await tx.query<{ "QUERY PLAN": string }>(
      `EXPLAIN
       SELECT r.id
       FROM rooms.rooms r
       WHERE r.is_active = true AND r.type = $1 AND r.price_per_night >= $2
       ORDER BY r.price_per_night ASC, r.id ASC
       LIMIT 12`,
      ["Deluxe", 10000],
    );
    expect(explainRes.rows.length).toBeGreaterThan(0);
  });

  it("manages room images, cover promotion, deletion fallback, and cascade delete", async () => {
    const tx = getClient();

    const room = await roomModel.create(tx, {
      number: "920-IMG",
      type: "Double",
      pricePerNight: 12000,
      capacity: 2,
      facilities: ["Wi-Fi"],
      description: "Image test room",
    });

    const img1 = await imageModel.create(tx, {
      roomId: room.id,
      key: "rooms/test-1.webp",
      isCover: false,
      imageBaseUrl: "https://cdn.example/hotel/",
    });
    expect(img1.isCover).toBe(true);
    expect(img1.sortOrder).toBe(0);
    expect(img1.urls).toEqual({
      sm: "https://cdn.example/hotel/rooms/test-1.webp",
      md: "https://cdn.example/hotel/rooms/test-1.webp",
      lg: "https://cdn.example/hotel/rooms/test-1.webp",
    });

    const img2 = await imageModel.create(tx, {
      roomId: room.id,
      key: "rooms/test-2.webp",
      isCover: false,
    });
    expect(img2.isCover).toBe(false);
    expect(img2.sortOrder).toBe(1);

    const img3 = await imageModel.create(tx, {
      roomId: room.id,
      key: "rooms/test-3.webp",
      isCover: true,
    });
    expect(img3.isCover).toBe(true);
    expect(img3.sortOrder).toBe(2);
    expect(await imageModel.countByRoomId(tx, room.id)).toBe(3);

    const afterImg3 = await roomModel.findById(tx, room.id);
    expect(afterImg3?.coverImage?.id).toBe(img3.id);
    expect(afterImg3?.images.filter((img) => img.isCover).map((img) => img.id)).toEqual([img3.id]);

    expect(await imageModel.setCover(tx, room.id, 999_999_999)).toBeNull();
    const stillImg3 = await imageModel.findById(tx, room.id, img3.id);
    expect(stillImg3?.isCover).toBe(true);

    const promoted = await imageModel.setCover(tx, room.id, img2.id);
    expect(promoted?.isCover).toBe(true);

    const deletedCover = await imageModel.delete(tx, room.id, img2.id);
    expect(deletedCover).toEqual({
      id: img2.id,
      roomId: room.id,
      key: "rooms/test-2.webp",
      wasCover: true,
      promotedCoverId: img1.id,
    });
    expect(await imageModel.findById(tx, room.id, img1.id)).toMatchObject({ isCover: true });
    expect(await imageModel.delete(tx, room.id, 999_999_999)).toBeNull();

    await tx.query(`DELETE FROM rooms.rooms WHERE id = $1`, [room.id]);
    expect(await imageModel.listByRoomId(tx, room.id)).toEqual([]);
  });

  it("builds image variant URLs cleanly", () => {
    expect(buildImageUrls("/rooms/room-01-1.webp", "/images/")).toEqual({
      sm: "/images/rooms/room-01-1.webp",
      md: "/images/rooms/room-01-1.webp",
      lg: "/images/rooms/room-01-1.webp",
    });
  });

  it("inserts a sentinel room in a transaction that rolls back", async () => {
    const tx = getClient();
    await roomModel.create(tx, {
      number: "999-ROLLBACK",
      type: "Single",
      pricePerNight: 6000,
      capacity: 1,
      facilities: [],
      description: "Rollback check",
    });
    expect(await roomModel.findByNumber(tx, "999-ROLLBACK")).not.toBeNull();
  });

  it("confirms sentinel room from previous test was rolled back", async () => {
    const tx = getClient();
    expect(await roomModel.findByNumber(tx, "999-ROLLBACK")).toBeNull();
  });
});
