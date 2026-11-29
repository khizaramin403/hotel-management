import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

type RoomType = "Single" | "Double" | "Deluxe" | "Suite" | "Family";

interface SeedRoomSpec {
  number: string;
  type: RoomType;
  pricePerNight: number;
  capacity: number;
  facilities: string[];
  description: string;
}

// Same order as apps/web/src/mocks/seed/rooms.ts: 101-104, 201-204, 301-302, 210-211.
const SEED_ROOMS: readonly SeedRoomSpec[] = [
  {
    number: "101",
    type: "Single",
    pricePerNight: 6000,
    capacity: 1,
    facilities: ["Wi-Fi", "Air conditioning", "TV", "Desk"],
    description:
      "Compact first-floor single room with a quiet courtyard window, writing desk, and private shower.",
  },
  {
    number: "102",
    type: "Single",
    pricePerNight: 7500,
    capacity: 1,
    facilities: ["Wi-Fi", "Air conditioning", "TV", "Coffee maker"],
    description:
      "Bright single room suited for solo stays, featuring a queen-width single bed and tea station.",
  },
  {
    number: "103",
    type: "Double",
    pricePerNight: 10000,
    capacity: 2,
    facilities: ["Wi-Fi", "Air conditioning", "TV", "Mini fridge"],
    description:
      "Comfortable double room with one queen bed, blackout curtains, and easy access to the lobby.",
  },
  {
    number: "104",
    type: "Double",
    pricePerNight: 11500,
    capacity: 2,
    facilities: ["Wi-Fi", "Air conditioning", "Breakfast", "TV"],
    description:
      "Garden-facing double room with breakfast included, soft linens, and a walk-in rain shower.",
  },
  {
    number: "201",
    type: "Deluxe",
    pricePerNight: 15000,
    capacity: 2,
    facilities: ["Wi-Fi", "Air conditioning", "Breakfast", "TV", "Balcony"],
    description:
      "Second-floor deluxe room with a private balcony, natural daylight, and breakfast for two.",
  },
  {
    number: "202",
    type: "Deluxe",
    pricePerNight: 16500,
    capacity: 2,
    facilities: ["Wi-Fi", "Air conditioning", "Breakfast", "TV", "Desk"],
    description:
      "Spacious deluxe room with a calm neutral interior, dedicated workspace, and king-size bed.",
  },
  {
    number: "203",
    type: "Deluxe",
    pricePerNight: 17500,
    capacity: 3,
    facilities: ["Wi-Fi", "Air conditioning", "Breakfast", "TV", "Seating area"],
    description:
      "Corner deluxe room offering extra floor space, a reading armchair, and courtyard views.",
  },
  {
    number: "204",
    type: "Deluxe",
    pricePerNight: 18500,
    capacity: 3,
    facilities: ["Wi-Fi", "Air conditioning", "Breakfast", "TV", "Balcony"],
    description:
      "Top-tier deluxe room with twin or king bedding, shaded terrace seating, and evening turndown.",
  },
  {
    number: "301",
    type: "Suite",
    pricePerNight: 26000,
    capacity: 3,
    facilities: ["Wi-Fi", "Air conditioning", "Breakfast", "TV", "Living room", "Bathtub"],
    description:
      "Third-floor suite featuring a separate lounge, soaking bathtub, and quiet views above the trees.",
  },
  {
    number: "302",
    type: "Suite",
    pricePerNight: 30000,
    capacity: 4,
    facilities: [
      "Wi-Fi",
      "Air conditioning",
      "Breakfast",
      "TV",
      "Living room",
      "Bathtub",
      "Balcony",
    ],
    description:
      "Flagship corner suite with a full sitting room, dining table, balcony, and deep soaking tub.",
  },
  {
    number: "210",
    type: "Family",
    pricePerNight: 20000,
    capacity: 4,
    facilities: ["Wi-Fi", "Air conditioning", "Breakfast", "TV", "Mini fridge"],
    description:
      "Practical family room with one double bed, two twin beds, and space for luggage and strollers.",
  },
  {
    number: "211",
    type: "Family",
    pricePerNight: 24000,
    capacity: 6,
    facilities: ["Wi-Fi", "Air conditioning", "Breakfast", "TV", "Kitchenette", "Dining area"],
    description:
      "Large two-bay family room with interconnecting sleeping zones, dining nook, and kitchenette.",
  },
];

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

async function main(): Promise<void> {
  loadDotEnvFile(path.resolve(process.cwd(), ".env"));

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to seed rooms");
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
  });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (let index = 0; index < SEED_ROOMS.length; index += 1) {
      const room = SEED_ROOMS[index];
      if (!room) {
        continue;
      }

      const roomResult = await client.query<{ id: number; number: string; type: string }>(
        `INSERT INTO rooms.rooms (number, type, price_per_night, capacity, facilities, description, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, true)
         ON CONFLICT (number)
         DO UPDATE SET
           type = EXCLUDED.type,
           price_per_night = EXCLUDED.price_per_night,
           capacity = EXCLUDED.capacity,
           facilities = EXCLUDED.facilities,
           description = EXCLUDED.description,
           is_active = EXCLUDED.is_active,
           updated_at = NOW()
         RETURNING id, number, type`,
        [
          room.number,
          room.type,
          room.pricePerNight,
          room.capacity,
          room.facilities,
          room.description,
        ],
      );

      const seededRoom = roomResult.rows[0];
      if (!seededRoom) {
        throw new Error(`Failed to upsert seed room ${room.number}`);
      }

      const nn = String(index + 1).padStart(2, "0");
      const existingImagesResult = await client.query<{ id: number; s3_key: string }>(
        `SELECT id, s3_key
         FROM rooms.room_images
         WHERE room_id = $1`,
        [seededRoom.id],
      );
      const existingByKey = new Map(existingImagesResult.rows.map((row) => [row.s3_key, row.id]));
      const coverKey = `rooms/room-${nn}-1.webp`;

      // Ensure only the seeded cover slot remains marked as cover when re-seeding.
      await client.query(
        `UPDATE rooms.room_images
         SET is_cover = false
         WHERE room_id = $1 AND s3_key <> $2 AND is_cover = true`,
        [seededRoom.id, coverKey],
      );

      for (const slot of [1, 2, 3] as const) {
        const key = `rooms/room-${nn}-${slot}.webp`;
        const isCover = slot === 1;
        const sortOrder = slot - 1;
        const existingId = existingByKey.get(key);

        if (existingId !== undefined) {
          await client.query(
            `UPDATE rooms.room_images
             SET is_cover = $2, sort_order = $3
             WHERE id = $1`,
            [existingId, isCover, sortOrder],
          );
        } else {
          await client.query(
            `INSERT INTO rooms.room_images (room_id, s3_key, is_cover, sort_order)
             VALUES ($1, $2, $3, $4)`,
            [seededRoom.id, key, isCover, sortOrder],
          );
        }
      }

      console.log(
        `Seeded room ${seededRoom.number} (id=${seededRoom.id}, type=${seededRoom.type}) with 3 images`,
      );
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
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

main().catch((error: unknown) => {
  console.error("Room seed failed:", formatSeedError(error));
  process.exit(1);
});
