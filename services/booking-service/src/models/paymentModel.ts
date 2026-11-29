import type { Payment, PaymentStatus } from "@hotel/shared";
import type { DbExecutor } from "./types";

export interface CreatePaymentInput {
  bookingId: number;
  amount: number;
  status?: PaymentStatus;
  providerRef?: string | null;
}

interface PaymentDbRow {
  id: number;
  booking_id: number;
  amount: number;
  status: PaymentStatus;
  provider_ref: string | null;
}

function mapPaymentRow(row: PaymentDbRow): Payment {
  return {
    id: row.id,
    bookingId: row.booking_id,
    amount: row.amount,
    status: row.status,
    providerRef: row.provider_ref,
  };
}

/** Creates a payment record linked to a booking. */
export async function createPayment(db: DbExecutor, input: CreatePaymentInput): Promise<Payment> {
  const status: PaymentStatus = input.status ?? "pending";
  const result = await db.query<PaymentDbRow>(
    `INSERT INTO bookings.payments (booking_id, amount, status, provider_ref)
     VALUES ($1, $2, $3, $4)
     RETURNING id, booking_id, amount, status, provider_ref`,
    [input.bookingId, input.amount, status, input.providerRef ?? null],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert payment record");
  }
  return mapPaymentRow(row);
}

/** Finds a payment by numeric ID. */
export async function findById(db: DbExecutor, id: number): Promise<Payment | null> {
  const result = await db.query<PaymentDbRow>(
    `SELECT id, booking_id, amount, status, provider_ref
     FROM bookings.payments
     WHERE id = $1
     LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

/** Locks and returns a payment row inside an active transaction via `SELECT ... FOR UPDATE`. */
export async function findByIdForUpdate(db: DbExecutor, id: number): Promise<Payment | null> {
  const result = await db.query<PaymentDbRow>(
    `SELECT id, booking_id, amount, status, provider_ref
     FROM bookings.payments
     WHERE id = $1
     FOR UPDATE`,
    [id],
  );
  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

/** Finds the latest payment associated with a booking ID. */
export async function findByBookingId(db: DbExecutor, bookingId: number): Promise<Payment | null> {
  const result = await db.query<PaymentDbRow>(
    `SELECT id, booking_id, amount, status, provider_ref
     FROM bookings.payments
     WHERE booking_id = $1
     ORDER BY id DESC
     LIMIT 1`,
    [bookingId],
  );
  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

/** Lists all payment attempts for a booking ordered newest first. */
export async function listByBookingId(db: DbExecutor, bookingId: number): Promise<Payment[]> {
  const result = await db.query<PaymentDbRow>(
    `SELECT id, booking_id, amount, status, provider_ref
     FROM bookings.payments
     WHERE booking_id = $1
     ORDER BY id DESC`,
    [bookingId],
  );
  return result.rows.map(mapPaymentRow);
}

/** Updates payment status and optional provider reference by payment ID. */
export async function updateStatus(
  db: DbExecutor,
  id: number,
  status: PaymentStatus,
  providerRef?: string | null,
): Promise<Payment | null> {
  const result = await db.query<PaymentDbRow>(
    `UPDATE bookings.payments
     SET
       status = $2,
       provider_ref = COALESCE($3, provider_ref),
       updated_at = NOW()
     WHERE id = $1
     RETURNING id, booking_id, amount, status, provider_ref`,
    [id, status, providerRef ?? null],
  );
  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

/** Marks any paid payment for a booking as refunded when the booking is cancelled. */
export async function markRefundedByBookingId(
  db: DbExecutor,
  bookingId: number,
): Promise<Payment | null> {
  const result = await db.query<PaymentDbRow>(
    `UPDATE bookings.payments
     SET status = 'refunded', updated_at = NOW()
     WHERE id = (
       SELECT id
       FROM bookings.payments
       WHERE booking_id = $1 AND status = 'paid'
       ORDER BY id DESC
       LIMIT 1
     )
     RETURNING id, booking_id, amount, status, provider_ref`,
    [bookingId],
  );
  const row = result.rows[0];
  return row ? mapPaymentRow(row) : null;
}

export const paymentModel = {
  create: createPayment,
  findById,
  findByIdForUpdate,
  findByBookingId,
  listByBookingId,
  updateStatus,
  markRefundedByBookingId,
};
