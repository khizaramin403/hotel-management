/**
 * Development booking seed script.
 *
 * Assumption: `pnpm seed:auth` (users 1..3) and `pnpm seed:rooms` (rooms 1..12)
 * have already been executed. Because `bookings.bookings` stores `user_id` and
 * `room_id` as plain integers without cross-schema foreign keys, this script
 * references user IDs 1..3 and room IDs 1..12 directly with room snapshots.
 */
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

type RoomType = "Single" | "Double" | "Deluxe" | "Suite" | "Family";
type BookingStatus = "pending" | "confirmed" | "checked_in" | "checked_out" | "cancelled";
type PaymentStatus = "pending" | "paid" | "failed" | "refunded";

interface SeedRoomInfo {
  id: number;
  number: string;
  type: RoomType;
  pricePerNight: number;
}

interface SeedBookingSpec {
  keySuffix: string;
  userId: 1 | 2 | 3;
  guestName: string;
  roomId: number;
  checkInOffset: number;
  checkOutOffset: number;
  guests: number;
  status: BookingStatus;
  paymentStatus: PaymentStatus | null;
  createdOffsetDays: number;
}

const MS_PER_DAY = 86_400_000;

const SEED_ROOM_INFO: readonly SeedRoomInfo[] = [
  { id: 1, number: "101", type: "Single", pricePerNight: 6000 },
  { id: 2, number: "102", type: "Single", pricePerNight: 7500 },
  { id: 3, number: "103", type: "Double", pricePerNight: 10000 },
  { id: 4, number: "104", type: "Double", pricePerNight: 11500 },
  { id: 5, number: "201", type: "Deluxe", pricePerNight: 15000 },
  { id: 6, number: "202", type: "Deluxe", pricePerNight: 16500 },
  { id: 7, number: "203", type: "Deluxe", pricePerNight: 17500 },
  { id: 8, number: "204", type: "Deluxe", pricePerNight: 18500 },
  { id: 9, number: "301", type: "Suite", pricePerNight: 26000 },
  { id: 10, number: "302", type: "Suite", pricePerNight: 30000 },
  { id: 11, number: "210", type: "Family", pricePerNight: 20000 },
  { id: 12, number: "211", type: "Family", pricePerNight: 24000 },
];

const SEED_BOOKINGS: readonly SeedBookingSpec[] = [
  // Past (checked_out)
  {
    keySuffix: "1031",
    userId: 1,
    guestName: "Guest User",
    roomId: 1,
    checkInOffset: -12,
    checkOutOffset: -10,
    guests: 1,
    status: "checked_out",
    paymentStatus: "paid",
    createdOffsetDays: -16,
  },
  {
    keySuffix: "1032",
    userId: 1,
    guestName: "Guest User",
    roomId: 3,
    checkInOffset: -8,
    checkOutOffset: -5,
    guests: 2,
    status: "checked_out",
    paymentStatus: "paid",
    createdOffsetDays: -12,
  },
  {
    keySuffix: "1033",
    userId: 2,
    guestName: "Amina Tariq",
    roomId: 5,
    checkInOffset: -7,
    checkOutOffset: -4,
    guests: 2,
    status: "checked_out",
    paymentStatus: "paid",
    createdOffsetDays: -11,
  },
  {
    keySuffix: "1034",
    userId: 3,
    guestName: "Bilal Ahmed",
    roomId: 9,
    checkInOffset: -4,
    checkOutOffset: -2,
    guests: 2,
    status: "checked_out",
    paymentStatus: "paid",
    createdOffsetDays: -9,
  },
  // Cancelled
  {
    keySuffix: "1035",
    userId: 1,
    guestName: "Guest User",
    roomId: 2,
    checkInOffset: -3,
    checkOutOffset: -1,
    guests: 1,
    status: "cancelled",
    paymentStatus: "refunded",
    createdOffsetDays: -8,
  },
  {
    keySuffix: "1036",
    userId: 1,
    guestName: "Guest User",
    roomId: 5,
    checkInOffset: 2,
    checkOutOffset: 4,
    guests: 2,
    status: "cancelled",
    paymentStatus: "refunded",
    createdOffsetDays: -5,
  },
  {
    keySuffix: "1037",
    userId: 2,
    guestName: "Amina Tariq",
    roomId: 7,
    checkInOffset: 4,
    checkOutOffset: 6,
    guests: 2,
    status: "cancelled",
    paymentStatus: "failed",
    createdOffsetDays: -4,
  },
  // Checked in
  {
    keySuffix: "1038",
    userId: 1,
    guestName: "Guest User",
    roomId: 4,
    checkInOffset: -1,
    checkOutOffset: 2,
    guests: 2,
    status: "checked_in",
    paymentStatus: "paid",
    createdOffsetDays: -6,
  },
  {
    keySuffix: "1039",
    userId: 3,
    guestName: "Bilal Ahmed",
    roomId: 8,
    checkInOffset: 0,
    checkOutOffset: 3,
    guests: 3,
    status: "checked_in",
    paymentStatus: "paid",
    createdOffsetDays: -3,
  },
  // Confirmed (upcoming & today)
  {
    keySuffix: "1040",
    userId: 1,
    guestName: "Guest User",
    roomId: 11,
    checkInOffset: 0,
    checkOutOffset: 2,
    guests: 4,
    status: "confirmed",
    paymentStatus: "paid",
    createdOffsetDays: -2,
  },
  {
    keySuffix: "1041",
    userId: 1,
    guestName: "Guest User",
    roomId: 7,
    checkInOffset: 1,
    checkOutOffset: 4,
    guests: 2,
    status: "confirmed",
    paymentStatus: "paid",
    createdOffsetDays: -2,
  },
  {
    keySuffix: "1042",
    userId: 2,
    guestName: "Amina Tariq",
    roomId: 10,
    checkInOffset: 3,
    checkOutOffset: 6,
    guests: 3,
    status: "confirmed",
    paymentStatus: "paid",
    createdOffsetDays: -1,
  },
  // Pending (upcoming)
  {
    keySuffix: "1043",
    userId: 1,
    guestName: "Guest User",
    roomId: 12,
    checkInOffset: 5,
    checkOutOffset: 8,
    guests: 5,
    status: "pending",
    paymentStatus: "pending",
    createdOffsetDays: 0,
  },
  {
    keySuffix: "1044",
    userId: 3,
    guestName: "Bilal Ahmed",
    roomId: 6,
    checkInOffset: 9,
    checkOutOffset: 11,
    guests: 2,
    status: "pending",
    paymentStatus: null,
    createdOffsetDays: 0,
  },
];

function addDaysCalendarDate(baseDateStr: string, offsetDays: number): string {
  const [year, month, day] = baseDateStr.split("-").map(Number);
  const utcMs = Date.UTC(year ?? 2026, (month ?? 1) - 1, day ?? 1) + offsetDays * MS_PER_DAY;
  return new Date(utcMs).toISOString().slice(0, 10);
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

async function main(): Promise<void> {
  loadDotEnvFile(path.resolve(process.cwd(), ".env"));

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to seed bookings");
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
  });

  const roomsById = new Map(SEED_ROOM_INFO.map((r) => [r.id, r]));
  const now = new Date();
  const todayUtc = now.toISOString().slice(0, 10);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (const spec of SEED_BOOKINGS) {
      const room = roomsById.get(spec.roomId);
      if (!room) {
        throw new Error(`Missing room info for roomId=${spec.roomId}`);
      }

      const idempotencyKey = `00000000-0000-4000-8000-00000000${spec.keySuffix}`;
      const existing = await client.query<{ id: number; status: string }>(
        `SELECT id, status
         FROM bookings.bookings
         WHERE user_id = $1 AND idempotency_key = $2::uuid
         LIMIT 1`,
        [spec.userId, idempotencyKey],
      );

      let bookingId = existing.rows[0]?.id;
      const checkIn = addDaysCalendarDate(todayUtc, spec.checkInOffset);
      const checkOut = addDaysCalendarDate(todayUtc, spec.checkOutOffset);
      const nights = spec.checkOutOffset - spec.checkInOffset;
      const subtotal = nights * room.pricePerNight;
      const taxAmount = Math.round(subtotal / 10);
      const totalPrice = subtotal + taxAmount;
      const createdAt = new Date(now.getTime() + spec.createdOffsetDays * MS_PER_DAY);
      const expiresAt = spec.status === "pending" ? new Date(now.getTime() + 15 * 60 * 1000) : null;

      if (bookingId === undefined) {
        const insertBooking = await client.query<{ id: number }>(
          `INSERT INTO bookings.bookings (
             user_id,
             guest_name,
             room_id,
             room_number,
             room_type,
             check_in,
             check_out,
             guests,
             nights,
             subtotal,
             tax_amount,
             total_price,
             status,
             expires_at,
             idempotency_key,
             created_at,
             updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5,
             $6::date, $7::date,
             $8, $9, $10, $11, $12,
             $13, $14, $15::uuid, $16, $16
           )
           RETURNING id`,
          [
            spec.userId,
            spec.guestName,
            room.id,
            room.number,
            room.type,
            checkIn,
            checkOut,
            spec.guests,
            nights,
            subtotal,
            taxAmount,
            totalPrice,
            spec.status,
            expiresAt,
            idempotencyKey,
            createdAt,
          ],
        );
        bookingId = insertBooking.rows[0]?.id;
        if (bookingId === undefined) {
          throw new Error(`Failed to insert seed booking ${spec.keySuffix}`);
        }
      }

      if (spec.paymentStatus !== null) {
        const existingPayment = await client.query<{ id: number }>(
          `SELECT id FROM bookings.payments WHERE booking_id = $1 LIMIT 1`,
          [bookingId],
        );

        if (existingPayment.rows.length === 0) {
          const providerRef =
            spec.paymentStatus === "pending" ? null : `seed_ref_${spec.keySuffix}`;
          await client.query(
            `INSERT INTO bookings.payments (booking_id, amount, status, provider_ref, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $5)`,
            [bookingId, totalPrice, spec.paymentStatus, providerRef, createdAt],
          );
        }
      }

      console.log(
        `Seeded booking id=${bookingId} room=${room.number} userId=${spec.userId} status=${spec.status} (${checkIn}..${checkOut})`,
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

main().catch((error: unknown) => {
  console.error("Booking seed failed:", formatSeedError(error));
  process.exit(1);
});
