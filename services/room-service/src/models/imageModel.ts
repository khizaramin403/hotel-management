import type { Image } from "@hotel/shared";
import { buildImageUrls } from "./imageUrls";
import type { DbExecutor } from "./types";

export interface CreateImageInput {
  roomId: number;
  key: string;
  isCover: boolean;
  sortOrder?: number;
  imageBaseUrl?: string;
}

export interface DeletedImageResult {
  id: number;
  roomId: number;
  key: string;
  wasCover: boolean;
  promotedCoverId: number | null;
}

interface ImageDbRow {
  id: number;
  room_id: number;
  s3_key: string;
  is_cover: boolean;
  sort_order: number;
  processed?: boolean;
}

interface DeletedImageDbRow {
  id: number;
  room_id: number;
  s3_key: string;
  was_cover: boolean;
  promoted_cover_id: number | null;
}

function mapImageRow(row: ImageDbRow, imageBaseUrl?: string): Image {
  return {
    id: row.id,
    key: row.s3_key,
    isCover: row.is_cover,
    sortOrder: row.sort_order,
    urls: buildImageUrls(row.s3_key, imageBaseUrl, Boolean(row.processed)),
  };
}

/** Lists all images for a room ordered by `sort_order ASC, id ASC`. */
export async function listByRoomId(
  db: DbExecutor,
  roomId: number,
  imageBaseUrl?: string,
): Promise<Image[]> {
  const result = await db.query<ImageDbRow>(
    `SELECT id, room_id, s3_key, is_cover, sort_order, processed
     FROM rooms.room_images
     WHERE room_id = $1
     ORDER BY sort_order ASC, id ASC`,
    [roomId],
  );
  return result.rows.map((row) => mapImageRow(row, imageBaseUrl));
}

/** Finds a single image belonging to the given room. */
export async function findById(
  db: DbExecutor,
  roomId: number,
  imageId: number,
  imageBaseUrl?: string,
): Promise<Image | null> {
  const result = await db.query<ImageDbRow>(
    `SELECT id, room_id, s3_key, is_cover, sort_order, processed
     FROM rooms.room_images
     WHERE id = $2 AND room_id = $1
     LIMIT 1`,
    [roomId, imageId],
  );
  const row = result.rows[0];
  return row ? mapImageRow(row, imageBaseUrl) : null;
}

/** Counts existing images for a room. */
export async function countByRoomId(db: DbExecutor, roomId: number): Promise<number> {
  const result = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM rooms.room_images
     WHERE room_id = $1`,
    [roomId],
  );
  return result.rows[0]?.total ?? 0;
}

/**
 * Inserts a room image, automatically clearing previous cover flags when `isCover` is true
 * or marking the image as cover when it is the room's first image.
 */
export async function createImage(db: DbExecutor, input: CreateImageInput): Promise<Image> {
  const result = await db.query<ImageDbRow>(
    `WITH stats AS (
       SELECT
         COUNT(*)::int AS image_count,
         COALESCE(MAX(sort_order), -1) + 1 AS next_sort_order
       FROM rooms.room_images
       WHERE room_id = $1
     ),
     cleared AS (
       UPDATE rooms.room_images
       SET is_cover = false
       WHERE room_id = $1 AND $3::boolean = true AND is_cover = true
     )
     INSERT INTO rooms.room_images (room_id, s3_key, is_cover, sort_order)
     SELECT
       $1,
       $2,
       ($3::boolean OR stats.image_count = 0),
       COALESCE($4::integer, stats.next_sort_order)
     FROM stats
     RETURNING id, room_id, s3_key, is_cover, sort_order, processed`,
    [input.roomId, input.key.trim(), input.isCover, input.sortOrder ?? null],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert room image record");
  }
  return mapImageRow(row, input.imageBaseUrl);
}

/** Promotes an existing room image to be the sole cover image for its room. */
export async function setCover(
  db: DbExecutor,
  roomId: number,
  imageId: number,
  imageBaseUrl?: string,
): Promise<Image | null> {
  const result = await db.query<ImageDbRow>(
    `WITH target AS (
       SELECT id
       FROM rooms.room_images
       WHERE id = $2 AND room_id = $1
     ),
     cleared AS (
       UPDATE rooms.room_images
       SET is_cover = false
       WHERE room_id = $1
         AND id <> $2
         AND is_cover = true
         AND EXISTS (SELECT 1 FROM target)
     )
     UPDATE rooms.room_images
     SET is_cover = true
     WHERE id = $2 AND room_id = $1
     RETURNING id, room_id, s3_key, is_cover, sort_order, processed`,
    [roomId, imageId],
  );
  const row = result.rows[0];
  return row ? mapImageRow(row, imageBaseUrl) : null;
}

/**
 * Deletes an image belonging to the room and promotes the next ordered image to cover
 * if the deleted image was the cover.
 */
export async function deleteImage(
  db: DbExecutor,
  roomId: number,
  imageId: number,
): Promise<DeletedImageResult | null> {
  const result = await db.query<DeletedImageDbRow>(
    `WITH deleted AS (
       DELETE FROM rooms.room_images
       WHERE id = $2 AND room_id = $1
       RETURNING id, room_id, s3_key, is_cover
     ),
     next_cover AS (
       SELECT id
       FROM rooms.room_images
       WHERE room_id = $1
         AND id NOT IN (SELECT id FROM deleted)
         AND EXISTS (SELECT 1 FROM deleted WHERE is_cover = true)
       ORDER BY sort_order ASC, id ASC
       LIMIT 1
     ),
     promoted AS (
       UPDATE rooms.room_images
       SET is_cover = true
       WHERE id IN (SELECT id FROM next_cover)
       RETURNING id
     )
     SELECT
       d.id,
       d.room_id,
       d.s3_key,
       d.is_cover AS was_cover,
       (SELECT id FROM promoted LIMIT 1) AS promoted_cover_id
     FROM deleted d`,
    [roomId, imageId],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    roomId: row.room_id,
    key: row.s3_key,
    wasCover: row.was_cover,
    promotedCoverId: row.promoted_cover_id,
  };
}

/** Marks an image as resized (`processed = true`) once all WebP variants are uploaded. */
export async function markProcessed(
  db: DbExecutor,
  imageId: number,
): Promise<{ id: number; roomId: number } | null> {
  const result = await db.query<{ id: number; room_id: number }>(
    `UPDATE rooms.room_images
     SET processed = true
     WHERE id = $1
     RETURNING id, room_id`,
    [imageId],
  );
  const row = result.rows[0];
  return row ? { id: row.id, roomId: row.room_id } : null;
}

export const imageModel = {
  listByRoomId,
  findById,
  countByRoomId,
  create: createImage,
  setCover,
  delete: deleteImage,
  markProcessed,
};
