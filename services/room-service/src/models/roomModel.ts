import {
  MAX_PAGE_LIMIT,
  type CreateRoomInput,
  type Image,
  type PaginationMeta,
  type Room,
  type RoomDetail,
  type RoomType,
  type UpdateRoomInput,
} from "@hotel/shared";
import { listByRoomId } from "./imageModel";
import { buildImageUrls } from "./imageUrls";
import type { DbExecutor } from "./types";

export interface ListRoomsFilters {
  type?: RoomType;
  minPrice?: number;
  maxPrice?: number;
  guests?: number;
  excludeRoomIds?: readonly number[];
  sort?: "price_asc" | "price_desc" | "number";
  q?: string;
  includeInactive?: boolean;
  isActive?: boolean;
  page?: number;
  limit?: number;
  imageBaseUrl?: string;
}

export interface RoomLookupOptions {
  includeInactive?: boolean;
  imageBaseUrl?: string;
}

interface RoomDbRow {
  id: number;
  number: string;
  type: RoomType;
  price_per_night: number;
  capacity: number;
  facilities: string[];
  description: string;
  is_active: boolean;
}

interface RoomWithCoverDbRow extends RoomDbRow {
  cover_id: number | null;
  cover_s3_key: string | null;
  cover_is_cover: boolean | null;
  cover_sort_order: number | null;
  cover_processed?: boolean | null;
}

const ORDER_BY_MAP = {
  price_asc: "r.price_per_night ASC, r.id ASC",
  price_desc: "r.price_per_night DESC, r.id ASC",
  number: "r.number ASC, r.id ASC",
} as const;

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function mapRoomBase(row: RoomDbRow): Omit<Room, "coverImage"> {
  return {
    id: row.id,
    number: row.number,
    type: row.type,
    pricePerNight: row.price_per_night,
    capacity: row.capacity,
    facilities: [...row.facilities],
    description: row.description,
    isActive: row.is_active,
  };
}

function mapCoverImage(row: RoomWithCoverDbRow, imageBaseUrl?: string): Image | null {
  if (
    row.cover_id === null ||
    row.cover_s3_key === null ||
    row.cover_is_cover === null ||
    row.cover_sort_order === null
  ) {
    return null;
  }
  return {
    id: row.cover_id,
    key: row.cover_s3_key,
    isCover: row.cover_is_cover,
    sortOrder: row.cover_sort_order,
    urls: buildImageUrls(row.cover_s3_key, imageBaseUrl, Boolean(row.cover_processed)),
  };
}

function mapRoomSummary(row: RoomWithCoverDbRow, imageBaseUrl?: string): Room {
  return {
    ...mapRoomBase(row),
    coverImage: mapCoverImage(row, imageBaseUrl),
  };
}

/** Lists rooms with filtering, sorting, single-query cover image lookup, and pagination metadata. */
export async function listRooms(
  db: DbExecutor,
  filters: ListRoomsFilters = {},
): Promise<{ items: Room[]; meta: PaginationMeta }> {
  const safePage = Math.max(1, Math.trunc(filters.page ?? 1));
  const safeLimit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.trunc(filters.limit ?? 12)));
  const offset = (safePage - 1) * safeLimit;

  const conditions: string[] = [];
  const params: unknown[] = [];
  const pushParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  // Use literal `true`/`false` so Postgres can match the partial index `WHERE is_active = true`.
  if (!filters.includeInactive || filters.isActive === true) {
    conditions.push("r.is_active = true");
  } else if (filters.isActive === false) {
    conditions.push("r.is_active = false");
  }

  if (filters.type !== undefined) {
    conditions.push(`r.type = ${pushParam(filters.type)}`);
  }
  if (filters.minPrice !== undefined) {
    conditions.push(`r.price_per_night >= ${pushParam(filters.minPrice)}`);
  }
  if (filters.maxPrice !== undefined) {
    conditions.push(`r.price_per_night <= ${pushParam(filters.maxPrice)}`);
  }
  if (filters.guests !== undefined) {
    conditions.push(`r.capacity >= ${pushParam(filters.guests)}`);
  }
  if (filters.q !== undefined) {
    const trimmedQ = filters.q.trim();
    if (trimmedQ.length > 0) {
      conditions.push(
        `r.number ILIKE ${pushParam(`%${escapeLikePattern(trimmedQ)}%`)} ESCAPE '\\'`,
      );
    }
  }
  if (filters.excludeRoomIds && filters.excludeRoomIds.length > 0) {
    conditions.push(`NOT (r.id = ANY(${pushParam([...filters.excludeRoomIds])}::int[]))`);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderSql = filters.sort ? ORDER_BY_MAP[filters.sort] : "r.id ASC";

  const countResult = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM rooms.rooms r
     ${whereSql}`,
    [...params],
  );
  const total = countResult.rows[0]?.total ?? 0;

  const limitParam = pushParam(safeLimit);
  const offsetParam = pushParam(offset);

  const listResult = await db.query<RoomWithCoverDbRow>(
    `SELECT
       r.id,
       r.number,
       r.type,
       r.price_per_night,
       r.capacity,
       r.facilities,
       r.description,
       r.is_active,
       ci.id AS cover_id,
       ci.s3_key AS cover_s3_key,
       ci.is_cover AS cover_is_cover,
       ci.sort_order AS cover_sort_order,
       ci.processed AS cover_processed
     FROM rooms.rooms r
     LEFT JOIN LATERAL (
       SELECT id, s3_key, is_cover, sort_order, processed
       FROM rooms.room_images
       WHERE room_id = r.id
       ORDER BY is_cover DESC, sort_order ASC, id ASC
       LIMIT 1
     ) ci ON true
     ${whereSql}
     ORDER BY ${orderSql}
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params,
  );

  return {
    items: listResult.rows.map((row) => mapRoomSummary(row, filters.imageBaseUrl)),
    meta: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit),
    },
  };
}

/** Finds a room by ID including its full ordered image list. */
export async function findById(
  db: DbExecutor,
  id: number,
  options: RoomLookupOptions = {},
): Promise<RoomDetail | null> {
  const activeFilter = options.includeInactive ? "" : "AND is_active = true";
  const result = await db.query<RoomDbRow>(
    `SELECT id, number, type, price_per_night, capacity, facilities, description, is_active
     FROM rooms.rooms
     WHERE id = $1 ${activeFilter}
     LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }

  const images = await listByRoomId(db, row.id, options.imageBaseUrl);
  const coverImage = images.find((img) => img.isCover) ?? images[0] ?? null;

  return {
    ...mapRoomBase(row),
    coverImage,
    images,
  };
}

/** Finds a room summary by ID with its cover image (used by internal lookups). */
export async function findSummaryById(
  db: DbExecutor,
  id: number,
  options: RoomLookupOptions = {},
): Promise<Room | null> {
  const activeFilter = options.includeInactive ? "" : "AND r.is_active = true";
  const result = await db.query<RoomWithCoverDbRow>(
    `SELECT
       r.id,
       r.number,
       r.type,
       r.price_per_night,
       r.capacity,
       r.facilities,
       r.description,
       r.is_active,
       ci.id AS cover_id,
       ci.s3_key AS cover_s3_key,
       ci.is_cover AS cover_is_cover,
       ci.sort_order AS cover_sort_order,
       ci.processed AS cover_processed
     FROM rooms.rooms r
     LEFT JOIN LATERAL (
       SELECT id, s3_key, is_cover, sort_order, processed
       FROM rooms.room_images
       WHERE room_id = r.id
       ORDER BY is_cover DESC, sort_order ASC, id ASC
       LIMIT 1
     ) ci ON true
     WHERE r.id = $1 ${activeFilter}
     LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  return row ? mapRoomSummary(row, options.imageBaseUrl) : null;
}

/** Finds a room summary by its unique room number. */
export async function findByNumber(
  db: DbExecutor,
  number: string,
  options: { imageBaseUrl?: string } = {},
): Promise<Room | null> {
  const result = await db.query<RoomWithCoverDbRow>(
    `SELECT
       r.id,
       r.number,
       r.type,
       r.price_per_night,
       r.capacity,
       r.facilities,
       r.description,
       r.is_active,
       ci.id AS cover_id,
       ci.s3_key AS cover_s3_key,
       ci.is_cover AS cover_is_cover,
       ci.sort_order AS cover_sort_order,
       ci.processed AS cover_processed
     FROM rooms.rooms r
     LEFT JOIN LATERAL (
       SELECT id, s3_key, is_cover, sort_order, processed
       FROM rooms.room_images
       WHERE room_id = r.id
       ORDER BY is_cover DESC, sort_order ASC, id ASC
       LIMIT 1
     ) ci ON true
     WHERE r.number = $1
     LIMIT 1`,
    [number.trim()],
  );
  const row = result.rows[0];
  return row ? mapRoomSummary(row, options.imageBaseUrl) : null;
}

/** Inserts a new active room record and returns its initial `RoomDetail` shape. */
export async function createRoom(db: DbExecutor, input: CreateRoomInput): Promise<RoomDetail> {
  const facilities = input.facilities.map((item) => item.trim());
  const result = await db.query<RoomDbRow>(
    `INSERT INTO rooms.rooms (number, type, price_per_night, capacity, facilities, description)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, number, type, price_per_night, capacity, facilities, description, is_active`,
    [
      input.number.trim(),
      input.type,
      input.pricePerNight,
      input.capacity,
      facilities,
      input.description.trim(),
    ],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert room record");
  }
  return {
    ...mapRoomBase(row),
    coverImage: null,
    images: [],
  };
}

/** Updates mutable fields on an existing room and returns the updated `RoomDetail`, or `null` if missing. */
export async function updateRoom(
  db: DbExecutor,
  id: number,
  input: UpdateRoomInput,
  options: { imageBaseUrl?: string } = {},
): Promise<RoomDetail | null> {
  const assignments: string[] = [];
  const params: unknown[] = [];
  const pushParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (input.number !== undefined) {
    assignments.push(`number = ${pushParam(input.number.trim())}`);
  }
  if (input.type !== undefined) {
    assignments.push(`type = ${pushParam(input.type)}`);
  }
  if (input.pricePerNight !== undefined) {
    assignments.push(`price_per_night = ${pushParam(input.pricePerNight)}`);
  }
  if (input.capacity !== undefined) {
    assignments.push(`capacity = ${pushParam(input.capacity)}`);
  }
  if (input.facilities !== undefined) {
    assignments.push(`facilities = ${pushParam(input.facilities.map((item) => item.trim()))}`);
  }
  if (input.description !== undefined) {
    assignments.push(`description = ${pushParam(input.description.trim())}`);
  }
  if (input.isActive !== undefined) {
    assignments.push(`is_active = ${pushParam(input.isActive)}`);
  }

  assignments.push("updated_at = NOW()");
  const idParam = pushParam(id);

  const result = await db.query<RoomDbRow>(
    `UPDATE rooms.rooms
     SET ${assignments.join(", ")}
     WHERE id = ${idParam}
     RETURNING id, number, type, price_per_night, capacity, facilities, description, is_active`,
    params,
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }

  const images = await listByRoomId(db, row.id, options.imageBaseUrl);
  const coverImage = images.find((img) => img.isCover) ?? images[0] ?? null;

  return {
    ...mapRoomBase(row),
    coverImage,
    images,
  };
}

/** Soft-deletes a room by setting `is_active = false`, returning `true` if a row matched. */
export async function softDeleteRoom(db: DbExecutor, id: number): Promise<boolean> {
  const result = await db.query<{ id: number }>(
    `UPDATE rooms.rooms
     SET is_active = false, updated_at = NOW()
     WHERE id = $1
     RETURNING id`,
    [id],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Finds active room id and nightly rate for availability pricing calculation. */
export async function findPricingById(
  db: DbExecutor,
  id: number,
): Promise<{ id: number; pricePerNight: number } | null> {
  const result = await db.query<{ id: number; price_per_night: number }>(
    `SELECT id, price_per_night
     FROM rooms.rooms
     WHERE id = $1 AND is_active = true
     LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  return row ? { id: row.id, pricePerNight: row.price_per_night } : null;
}

/** Counts active rooms for internal reporting. */
export async function countActiveRooms(db: DbExecutor): Promise<number> {
  const result = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM rooms.rooms
     WHERE is_active = true`,
  );
  return result.rows[0]?.total ?? 0;
}

export const roomModel = {
  list: listRooms,
  findById,
  findPricingById,
  findSummaryById,
  findByNumber,
  create: createRoom,
  update: updateRoom,
  softDelete: softDeleteRoom,
  delete: softDeleteRoom,
  countActive: countActiveRooms,
};
