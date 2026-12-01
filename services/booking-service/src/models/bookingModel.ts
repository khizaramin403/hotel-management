import {
  MAX_PAGE_LIMIT,
  type Booking,
  type BookingPaymentSummary,
  type BookingStatus,
  type PaginationMeta,
  type PaymentStatus,
  type RoomType,
} from "@hotel/shared";
import type { DbExecutor } from "./types";

export interface CreateBookingRecordInput {
  userId: number;
  guestName: string;
  guestEmail?: string | null;
  roomId: number;
  roomNumber: string;
  roomType: RoomType;
  checkIn: string;
  checkOut: string;
  guests: number;
  nights: number;
  subtotal: number;
  taxAmount: number;
  totalPrice: number;
  status?: BookingStatus;
  expiresAt?: Date | null;
  idempotencyKey?: string | null;
}

export interface ListUserBookingsFilters {
  statuses?: readonly BookingStatus[];
  page?: number;
  limit?: number;
}

export interface ListAllBookingsFilters {
  statuses?: readonly BookingStatus[];
  from?: string;
  to?: string;
  q?: string;
  page?: number;
  limit?: number;
}

interface BookingDbRow {
  id: number;
  user_id: number;
  guest_name: string;
  room_id: number;
  room_number: string;
  room_type: RoomType;
  check_in: string;
  check_out: string;
  guests: number;
  nights: number;
  subtotal: number;
  tax_amount: number;
  total_price: number;
  status: BookingStatus;
  expires_at: Date | null;
  created_at: Date;
}

interface BookingWithPaymentDbRow extends BookingDbRow {
  payment_id: number | null;
  payment_status: PaymentStatus | null;
}

const BOOKING_SELECT_COLUMNS = `
  b.id,
  b.user_id,
  b.guest_name,
  b.room_id,
  b.room_number,
  b.room_type,
  to_char(b.check_in, 'YYYY-MM-DD') AS check_in,
  to_char(b.check_out, 'YYYY-MM-DD') AS check_out,
  b.guests,
  b.nights,
  b.subtotal,
  b.tax_amount,
  b.total_price,
  b.status,
  b.expires_at,
  b.created_at
`;

const BOOKING_JOIN_PAYMENT_SQL = `
  LEFT JOIN LATERAL (
    SELECT id, status
    FROM bookings.payments
    WHERE booking_id = b.id
    ORDER BY id DESC
    LIMIT 1
  ) p ON true
`;

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function mapPaymentSummary(row: {
  payment_id?: number | null;
  payment_status?: PaymentStatus | null;
}): BookingPaymentSummary | null {
  if (
    row.payment_id === undefined ||
    row.payment_id === null ||
    row.payment_status === undefined ||
    row.payment_status === null
  ) {
    return null;
  }
  return {
    id: row.payment_id,
    status: row.payment_status,
  };
}

function mapBookingRow(
  row: BookingDbRow & { payment_id?: number | null; payment_status?: PaymentStatus | null },
): Booking {
  return {
    id: row.id,
    userId: row.user_id,
    guestName: row.guest_name,
    roomId: row.room_id,
    roomNumber: row.room_number,
    roomType: row.room_type,
    checkIn: row.check_in,
    checkOut: row.check_out,
    guests: row.guests,
    nights: row.nights,
    subtotal: row.subtotal,
    taxAmount: row.tax_amount,
    totalPrice: row.total_price,
    status: row.status,
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    payment: mapPaymentSummary(row),
  };
}

/** Inserts a new booking record and returns the mapped `Booking` entity. */
export async function createBooking(
  db: DbExecutor,
  input: CreateBookingRecordInput,
): Promise<Booking> {
  const status: BookingStatus = input.status ?? "pending";
  const result = await db.query<BookingDbRow>(
    `INSERT INTO bookings.bookings (
       user_id,
       guest_name,
       guest_email,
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
       idempotency_key
     )
     VALUES (
       $1, $2, $3, $4, $5, $6,
       $7::date, $8::date,
       $9, $10, $11, $12, $13,
       $14, $15, $16::uuid
     )
     RETURNING
       id,
       user_id,
       guest_name,
       room_id,
       room_number,
       room_type,
       to_char(check_in, 'YYYY-MM-DD') AS check_in,
       to_char(check_out, 'YYYY-MM-DD') AS check_out,
       guests,
       nights,
       subtotal,
       tax_amount,
       total_price,
       status,
       expires_at,
       created_at`,
    [
      input.userId,
      input.guestName.trim(),
      input.guestEmail ? input.guestEmail.trim().toLowerCase() : null,
      input.roomId,
      input.roomNumber.trim(),
      input.roomType,
      input.checkIn,
      input.checkOut,
      input.guests,
      input.nights,
      input.subtotal,
      input.taxAmount,
      input.totalPrice,
      status,
      input.expiresAt ?? null,
      input.idempotencyKey ?? null,
    ],
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert booking record");
  }
  return mapBookingRow(row);
}

/** Finds a booking by numeric ID along with its latest payment summary. */
export async function findById(db: DbExecutor, id: number): Promise<Booking | null> {
  const result = await db.query<BookingWithPaymentDbRow>(
    `SELECT
       ${BOOKING_SELECT_COLUMNS},
       p.id AS payment_id,
       p.status AS payment_status
     FROM bookings.bookings b
     ${BOOKING_JOIN_PAYMENT_SQL}
     WHERE b.id = $1
     LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  return row ? mapBookingRow(row) : null;
}

/** Locks and returns a booking row inside an active transaction via `SELECT ... FOR UPDATE`. */
export async function findByIdForUpdate(db: DbExecutor, id: number): Promise<Booking | null> {
  const result = await db.query<BookingDbRow>(
    `SELECT
       b.id,
       b.user_id,
       b.guest_name,
       b.room_id,
       b.room_number,
       b.room_type,
       to_char(b.check_in, 'YYYY-MM-DD') AS check_in,
       to_char(b.check_out, 'YYYY-MM-DD') AS check_out,
       b.guests,
       b.nights,
       b.subtotal,
       b.tax_amount,
       b.total_price,
       b.status,
       b.expires_at,
       b.created_at
     FROM bookings.bookings b
     WHERE b.id = $1
     FOR UPDATE`,
    [id],
  );
  const row = result.rows[0];
  return row ? mapBookingRow(row) : null;
}

/** Finds a booking created by the same user with a matching idempotency key. */
export async function findByIdempotencyKey(
  db: DbExecutor,
  userId: number,
  idempotencyKey: string,
): Promise<Booking | null> {
  const result = await db.query<BookingWithPaymentDbRow>(
    `SELECT
       ${BOOKING_SELECT_COLUMNS},
       p.id AS payment_id,
       p.status AS payment_status
     FROM bookings.bookings b
     ${BOOKING_JOIN_PAYMENT_SQL}
     WHERE b.user_id = $1 AND b.idempotency_key = $2::uuid
     LIMIT 1`,
    [userId, idempotencyKey],
  );
  const row = result.rows[0];
  return row ? mapBookingRow(row) : null;
}

/** Lists paginated bookings belonging to a specific user ordered newest first. */
export async function listByUser(
  db: DbExecutor,
  userId: number,
  filters: ListUserBookingsFilters = {},
): Promise<{ items: Booking[]; meta: PaginationMeta }> {
  const safePage = Math.max(1, Math.trunc(filters.page ?? 1));
  const safeLimit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.trunc(filters.limit ?? 10)));
  const offset = (safePage - 1) * safeLimit;

  const conditions: string[] = ["b.user_id = $1"];
  const params: unknown[] = [userId];
  const pushParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (filters.statuses && filters.statuses.length > 0) {
    conditions.push(`b.status = ANY(${pushParam([...filters.statuses])}::text[])`);
  }

  const whereSql = `WHERE ${conditions.join(" AND ")}`;

  const countResult = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM bookings.bookings b
     ${whereSql}`,
    [...params],
  );
  const total = countResult.rows[0]?.total ?? 0;

  const limitParam = pushParam(safeLimit);
  const offsetParam = pushParam(offset);

  const listResult = await db.query<BookingWithPaymentDbRow>(
    `SELECT
       ${BOOKING_SELECT_COLUMNS},
       p.id AS payment_id,
       p.status AS payment_status
     FROM bookings.bookings b
     ${BOOKING_JOIN_PAYMENT_SQL}
     ${whereSql}
     ORDER BY b.created_at DESC, b.id DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params,
  );

  return {
    items: listResult.rows.map(mapBookingRow),
    meta: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit),
    },
  };
}

/** Lists paginated bookings for staff/admin with status, date range, and reference/guest search filters. */
export async function listAll(
  db: DbExecutor,
  filters: ListAllBookingsFilters = {},
): Promise<{ items: Booking[]; meta: PaginationMeta }> {
  const safePage = Math.max(1, Math.trunc(filters.page ?? 1));
  const safeLimit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.trunc(filters.limit ?? 10)));
  const offset = (safePage - 1) * safeLimit;

  const conditions: string[] = [];
  const params: unknown[] = [];
  const pushParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (filters.statuses && filters.statuses.length > 0) {
    conditions.push(`b.status = ANY(${pushParam([...filters.statuses])}::text[])`);
  }
  if (filters.from !== undefined) {
    conditions.push(`b.check_in >= ${pushParam(filters.from)}::date`);
  }
  if (filters.to !== undefined) {
    conditions.push(`b.check_in <= ${pushParam(filters.to)}::date`);
  }
  if (filters.q !== undefined) {
    const trimmedQ = filters.q.trim();
    if (trimmedQ.length > 0) {
      const patternParam = pushParam(`%${escapeLikePattern(trimmedQ)}%`);
      conditions.push(
        `(b.guest_name ILIKE ${patternParam} ESCAPE '\\' OR ('BK-' || b.id::text) ILIKE ${patternParam} ESCAPE '\\')`,
      );
    }
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const countResult = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM bookings.bookings b
     ${whereSql}`,
    [...params],
  );
  const total = countResult.rows[0]?.total ?? 0;

  const limitParam = pushParam(safeLimit);
  const offsetParam = pushParam(offset);

  const listResult = await db.query<BookingWithPaymentDbRow>(
    `SELECT
       ${BOOKING_SELECT_COLUMNS},
       p.id AS payment_id,
       p.status AS payment_status
     FROM bookings.bookings b
     ${BOOKING_JOIN_PAYMENT_SQL}
     ${whereSql}
     ORDER BY b.created_at DESC, b.id DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params,
  );

  return {
    items: listResult.rows.map(mapBookingRow),
    meta: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit),
    },
  };
}

/** Updates booking status and optionally clears `expires_at`, returning the refreshed `Booking`. */
export async function updateStatus(
  db: DbExecutor,
  id: number,
  status: BookingStatus,
  options: { clearExpiresAt?: boolean } = {},
): Promise<Booking | null> {
  const clearExpires = options.clearExpiresAt === true;
  const result = await db.query<{ id: number }>(
    `UPDATE bookings.bookings
     SET
       status = $2,
       expires_at = CASE WHEN $3::boolean THEN NULL ELSE expires_at END,
       updated_at = NOW()
     WHERE id = $1
     RETURNING id`,
    [id, status, clearExpires],
  );
  if ((result.rowCount ?? 0) === 0) {
    return null;
  }
  return findById(db, id);
}

/** Atomically transitions booking status only if its current status matches one of `expectedStatuses`. */
export async function updateStatusIfCurrent(
  db: DbExecutor,
  id: number,
  expectedStatuses: readonly BookingStatus[],
  nextStatus: BookingStatus,
  options: { clearExpiresAt?: boolean } = {},
): Promise<Booking | null> {
  const clearExpires = options.clearExpiresAt === true;
  const result = await db.query<{ id: number }>(
    `UPDATE bookings.bookings
     SET
       status = $3,
       expires_at = CASE WHEN $4::boolean THEN NULL ELSE expires_at END,
       updated_at = NOW()
     WHERE id = $1 AND status = ANY($2::text[])
     RETURNING id`,
    [id, [...expectedStatuses], nextStatus, clearExpires],
  );
  if ((result.rowCount ?? 0) === 0) {
    return null;
  }
  return findById(db, id);
}

/** Returns distinct room IDs that have non-cancelled bookings overlapping `[checkIn, checkOut)`. */
export async function findUnavailableRoomIds(
  db: DbExecutor,
  checkIn: string,
  checkOut: string,
): Promise<number[]> {
  const result = await db.query<{ room_id: number }>(
    `SELECT DISTINCT room_id
     FROM bookings.bookings
     WHERE status <> 'cancelled'
       AND daterange(check_in, check_out) && daterange($1::date, $2::date)
     ORDER BY room_id ASC`,
    [checkIn, checkOut],
  );
  return result.rows.map((row) => row.room_id);
}

/** Returns the snapshotted `guest_email` for internal notification jobs (never exposed by API). */
export async function findGuestEmailById(
  db: DbExecutor,
  id: number,
): Promise<string | null> {
  const result = await db.query<{ guest_email: string | null }>(
    `SELECT guest_email
     FROM bookings.bookings
     WHERE id = $1
     LIMIT 1`,
    [id],
  );
  return result.rows[0]?.guest_email ?? null;
}

/** Cancels all pending bookings whose `expires_at` is at or before `asOf`, returning their IDs. */
export async function cancelExpiredPendingBookings(
  db: DbExecutor,
  asOf: Date = new Date(),
): Promise<number[]> {
  const result = await db.query<{ id: number }>(
    `UPDATE bookings.bookings
     SET
       status = 'cancelled',
       expires_at = NULL,
       updated_at = NOW()
     WHERE status = 'pending'
       AND expires_at IS NOT NULL
       AND expires_at <= $1
     RETURNING id`,
    [asOf],
  );
  return result.rows.map((row) => row.id);
}

// ---------------------------------------------------------------------------
// Report types
// ---------------------------------------------------------------------------

export interface DailySalesRow {
  date: string;
  revenue: number;
  bookings: number;
}

export interface SalesReportData {
  from: string;
  to: string;
  totalRevenue: number;
  bookingCount: number;
  daily: DailySalesRow[];
}

export interface DailyOccupancyRow {
  date: string;
  occupiedRooms: number;
  rate: number;
}

export interface OccupancyReportData {
  from: string;
  to: string;
  occupancyRate: number;
  roomNights: number;
  availableRoomNights: number;
  daily: DailyOccupancyRow[];
}

/**
 * Returns a daily sales report for the given date range.
 * Revenue counts confirmed, checked_in and checked_out bookings by check-in date.
 * Days without bookings appear as zero rows via generate_series.
 */
export async function getSalesReport(
  db: DbExecutor,
  from: string,
  to: string,
): Promise<SalesReportData> {
  const result = await db.query<{
    date: string;
    revenue: string;
    bookings: string;
  }>(
    `SELECT
       to_char(gs.day::date, 'YYYY-MM-DD') AS date,
       COALESCE(SUM(b.total_price), 0)::bigint::text AS revenue,
       COUNT(b.id)::text AS bookings
     FROM generate_series($1::date, $2::date, '1 day'::interval) AS gs(day)
     LEFT JOIN bookings.bookings b
       ON b.check_in = gs.day::date
       AND b.status IN ('confirmed', 'checked_in', 'checked_out')
     GROUP BY gs.day
     ORDER BY gs.day ASC`,
    [from, to],
  );

  const daily: DailySalesRow[] = result.rows.map((row) => ({
    date: row.date,
    revenue: Number(row.revenue),
    bookings: Number(row.bookings),
  }));

  const totalRevenue = daily.reduce((sum, d) => sum + d.revenue, 0);
  const bookingCount = daily.reduce((sum, d) => sum + d.bookings, 0);

  return { from, to, totalRevenue, bookingCount, daily };
}

/**
 * Returns a daily occupancy report for the given date range.
 * `activeRooms` is supplied by the caller (fetched from room-service).
 * A room-night is counted for each active booking that overlaps the given day.
 */
export async function getOccupancyReport(
  db: DbExecutor,
  from: string,
  to: string,
  activeRooms: number,
): Promise<OccupancyReportData> {
  const result = await db.query<{
    date: string;
    occupied_rooms: string;
  }>(
    `SELECT
       to_char(gs.day::date, 'YYYY-MM-DD') AS date,
       COUNT(DISTINCT b.room_id)::text AS occupied_rooms
     FROM generate_series($1::date, $2::date, '1 day'::interval) AS gs(day)
     LEFT JOIN bookings.bookings b
       ON b.status IN ('confirmed', 'checked_in', 'checked_out')
       AND daterange(b.check_in, b.check_out) @> gs.day::date
     GROUP BY gs.day
     ORDER BY gs.day ASC`,
    [from, to],
  );

  const daily: DailyOccupancyRow[] = result.rows.map((row) => {
    const occupiedRooms = Number(row.occupied_rooms);
    const rate = activeRooms > 0 ? Math.round((occupiedRooms / activeRooms) * 10000) / 100 : 0;
    return { date: row.date, occupiedRooms, rate };
  });

  const roomNights = daily.reduce((sum, d) => sum + d.occupiedRooms, 0);
  const availableRoomNights = activeRooms * daily.length;
  const occupancyRate =
    availableRoomNights > 0 ? Math.round((roomNights / availableRoomNights) * 10000) / 100 : 0;

  return { from, to, occupancyRate, roomNights, availableRoomNights, daily };
}

export const bookingModel = {
  create: createBooking,
  findById,
  findByIdForUpdate,
  findByIdempotencyKey,
  findGuestEmailById,
  cancelExpiredPendingBookings,
  listByUser,
  listAll,
  updateStatus,
  updateStatusIfCurrent,
  findUnavailableRoomIds,
  getSalesReport,
  getOccupancyReport,
};
