import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Pool } from "pg";

// Keep room order aligned with scripts/seed-rooms.ts (room-01 .. room-12).
const SEEDED_ROOM_NUMBERS = [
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
] as const;

const IMAGE_SLOTS = [1, 2, 3] as const;

const DEFAULT_ROOMS_IMAGE_DIR = path.resolve(process.cwd(), "apps/web/public/images/rooms");

export interface SeedImageCandidate {
  roomNumber: string;
  slot: 1 | 2 | 3;
  isCover: boolean;
  sortOrder: number;
  key: string;
  filePath: string;
  contentType: string;
}

export interface SeedImagesSummary {
  uploaded: number;
  skippedMissingFiles: number;
  skippedMissingRooms: number;
}

function loadDotEnvFile(envPath: string): void {
  if (!fs.existsSync(envPath)) {
    return;
  }

  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function detectContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") {
    return "image/jpeg";
  }
  if (ext === ".png") {
    return "image/png";
  }
  return "image/webp";
}

function resolveCandidateFilePath(
  sourceDir: string,
  nn: string,
  slot: 1 | 2 | 3,
): { filePath: string; key: string; contentType: string } | null {
  for (const ext of ["webp", "jpg", "jpeg", "png"]) {
    const filename = `room-${nn}-${slot}.${ext}`;
    const candidatePath = path.join(sourceDir, filename);
    if (fs.existsSync(candidatePath)) {
      return {
        filePath: candidatePath,
        key: `rooms/${filename}`,
        contentType: detectContentType(filename),
      };
    }
  }
  return null;
}

export function collectSeedImageCandidates(
  sourceDir: string = DEFAULT_ROOMS_IMAGE_DIR,
): { candidates: SeedImageCandidate[]; skippedMissingFiles: number } {
  const candidates: SeedImageCandidate[] = [];
  let skippedMissingFiles = 0;

  for (let index = 0; index < SEEDED_ROOM_NUMBERS.length; index += 1) {
    const roomNumber = SEEDED_ROOM_NUMBERS[index]!;
    const nn = String(index + 1).padStart(2, "0");

    for (const slot of IMAGE_SLOTS) {
      const resolved = resolveCandidateFilePath(sourceDir, nn, slot);
      if (!resolved) {
        skippedMissingFiles += 1;
        continue;
      }

      candidates.push({
        roomNumber,
        slot,
        isCover: slot === 1,
        sortOrder: slot - 1,
        key: resolved.key,
        filePath: resolved.filePath,
        contentType: resolved.contentType,
      });
    }
  }

  return { candidates, skippedMissingFiles };
}

function isBucketMissingError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
  return name === "NotFound" || name === "NoSuchBucket" || status === 404;
}

async function ensureBucketExists(s3: S3Client, bucket: string): Promise<void> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch (error: unknown) {
    if (isBucketMissingError(error)) {
      await s3.send(new CreateBucketCommand({ Bucket: bucket }));
      return;
    }
    throw error;
  }
}

export async function seedRoomImages(options: {
  sourceDir?: string;
  bucket?: string;
  s3: S3Client;
  pool: Pool;
}): Promise<SeedImagesSummary> {
  const sourceDir = options.sourceDir ?? DEFAULT_ROOMS_IMAGE_DIR;
  const bucket = options.bucket ?? "hotel-images";
  const { candidates, skippedMissingFiles } = collectSeedImageCandidates(sourceDir);

  if (candidates.length === 0) {
    return { uploaded: 0, skippedMissingFiles, skippedMissingRooms: 0 };
  }

  await ensureBucketExists(options.s3, bucket);

  const client = await options.pool.connect();
  let uploaded = 0;
  let skippedMissingRooms = 0;

  try {
    const roomsResult = await client.query<{ id: number; number: string }>(
      `SELECT id, number
       FROM rooms.rooms
       WHERE number = ANY($1::text[])`,
      [[...SEEDED_ROOM_NUMBERS]],
    );
    const roomIdByNumber = new Map(roomsResult.rows.map((row) => [row.number, row.id]));

    const groupedByRoom = new Map<number, SeedImageCandidate[]>();
    for (const candidate of candidates) {
      const roomId = roomIdByNumber.get(candidate.roomNumber);
      if (roomId === undefined) {
        skippedMissingRooms += 1;
        continue;
      }

      const body = fs.readFileSync(candidate.filePath);
      await options.s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: candidate.key,
          Body: body,
          ContentType: candidate.contentType,
        }),
      );
      uploaded += 1;

      const list = groupedByRoom.get(roomId) ?? [];
      list.push(candidate);
      groupedByRoom.set(roomId, list);
    }

    await client.query("BEGIN");
    for (const [roomId, roomCandidates] of groupedByRoom.entries()) {
      const existingResult = await client.query<{ id: number; s3_key: string }>(
        `SELECT id, s3_key
         FROM rooms.room_images
         WHERE room_id = $1`,
        [roomId],
      );
      const existingByKey = new Map(existingResult.rows.map((row) => [row.s3_key, row.id]));
      const coverKey = roomCandidates.find((item) => item.isCover)?.key ?? roomCandidates[0]?.key;

      if (coverKey) {
        await client.query(
          `UPDATE rooms.room_images
           SET is_cover = false
           WHERE room_id = $1 AND s3_key <> $2 AND is_cover = true`,
          [roomId, coverKey],
        );
      }

      for (const candidate of roomCandidates) {
        const existingId = existingByKey.get(candidate.key);
        if (existingId !== undefined) {
          await client.query(
            `UPDATE rooms.room_images
             SET is_cover = $2, sort_order = $3
             WHERE id = $1`,
            [existingId, candidate.isCover, candidate.sortOrder],
          );
        } else {
          await client.query(
            `INSERT INTO rooms.room_images (room_id, s3_key, is_cover, sort_order)
             VALUES ($1, $2, $3, $4)`,
            [roomId, candidate.key, candidate.isCover, candidate.sortOrder],
          );
        }
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  return { uploaded, skippedMissingFiles, skippedMissingRooms };
}

async function main(): Promise<void> {
  loadDotEnvFile(path.resolve(process.cwd(), ".env"));

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to seed room images");
  }

  const endpoint = process.env.S3_ENDPOINT?.trim() || "http://localhost:9000";
  const bucket = process.env.S3_BUCKET?.trim() || "hotel-images";
  const region = process.env.S3_REGION?.trim() || "us-east-1";
  const accessKey = process.env.S3_ACCESS_KEY?.trim() || "minioadmin";
  const secretKey = process.env.S3_SECRET_KEY?.trim() || "minioadmin";

  const s3 = new S3Client({
    endpoint,
    region,
    credentials: {
      accessKeyId: accessKey,
      secretAccessKey: secretKey,
    },
    forcePathStyle: true,
  });

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
  });

  try {
    const summary = await seedRoomImages({ bucket, s3, pool });
    console.log(
      `Seeded ${summary.uploaded} room image(s) to ${bucket} (skipped missing files: ${summary.skippedMissingFiles}, missing rooms: ${summary.skippedMissingRooms})`,
    );
  } finally {
    await pool.end();
  }
}

function formatSeedError(error: unknown): string {
  if (error instanceof AggregateError) {
    const messages = error.errors.map((item) => formatSeedError(item)).filter(Boolean);
    if (messages.length > 0) {
      return messages.join("; ");
    }
  }
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

const isDirectEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  main().catch((error: unknown) => {
    console.error("Image seed failed:", formatSeedError(error));
    process.exit(1);
  });
}
