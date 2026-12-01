import type { Logger } from "@hotel/service-kit";
import { bookingExpireJobSchema, JOB_NAME, QUEUE_NAME } from "@hotel/shared";
import { UnrecoverableError, Worker, type ConnectionOptions, type Job } from "bullmq";
import type Redis from "ioredis";
import type { Pool } from "pg";
import { bookingModel } from "../models/bookingModel";
import type { DbExecutor } from "../models/types";

export const EXPIRY_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export interface BookingExpiryRepo {
  findByIdForUpdate: typeof bookingModel.findByIdForUpdate;
  updateStatus: typeof bookingModel.updateStatus;
  cancelExpiredPendingBookings: typeof bookingModel.cancelExpiredPendingBookings;
}

function isPool(db: DbExecutor): db is Pool {
  return "connect" in db && typeof db.connect === "function";
}

async function withTransaction<T>(
  db: DbExecutor,
  fn: (executor: DbExecutor) => Promise<T>,
): Promise<T> {
  if (!isPool(db)) {
    return fn(db);
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Cancels a single booking inside a transaction (`SELECT ... FOR UPDATE`) only if its status is `pending`.
 * Returns `true` if the booking was cancelled, `false` if missing or already non-pending.
 */
export async function expirePendingBooking(
  db: DbExecutor,
  bookingId: number,
  options: { repo?: Partial<BookingExpiryRepo>; logger?: Logger } = {},
): Promise<boolean> {
  const repo: BookingExpiryRepo = {
    ...bookingModel,
    ...(options.repo ?? {}),
  };

  return withTransaction(db, async (tx) => {
    const existing = await repo.findByIdForUpdate(tx, bookingId);
    if (!existing) {
      options.logger?.debug({ bookingId }, "booking.expire skipped: booking not found");
      return false;
    }

    if (existing.status !== "pending") {
      options.logger?.debug(
        { bookingId, status: existing.status },
        "booking.expire skipped: booking is no longer pending",
      );
      return false;
    }

    await repo.updateStatus(tx, existing.id, "cancelled", { clearExpiresAt: true });
    options.logger?.info({ bookingId }, "cancelled expired pending booking");
    return true;
  });
}

/**
 * Safety sweep that atomically cancels all `pending` bookings whose `expires_at` is in the past.
 * Idempotent: running twice in a row only modifies bookings not yet cancelled.
 */
export async function sweepExpiredPendingBookings(
  db: DbExecutor,
  options: {
    asOf?: Date;
    repo?: Partial<BookingExpiryRepo>;
    logger?: Logger;
  } = {},
): Promise<number[]> {
  const repo: BookingExpiryRepo = {
    ...bookingModel,
    ...(options.repo ?? {}),
  };
  const asOf = options.asOf ?? new Date();
  const cancelledIds = await repo.cancelExpiredPendingBookings(db, asOf);
  if (cancelledIds.length > 0) {
    options.logger?.info(
      { cancelledIds, count: cancelledIds.length },
      "safety sweep cancelled expired pending bookings",
    );
  }
  return cancelledIds;
}

/** Processes a single `booking.expire` job from the `maintenance` queue. */
export async function processMaintenanceBookingJob(
  jobName: string,
  rawData: unknown,
  db: DbExecutor,
  options: { repo?: Partial<BookingExpiryRepo>; logger?: Logger } = {},
): Promise<boolean> {
  if (jobName !== JOB_NAME.BOOKING_EXPIRE) {
    options.logger?.debug({ jobName }, "ignoring non-expiry maintenance job in booking worker");
    return false;
  }

  const parsed = bookingExpireJobSchema.safeParse(rawData);
  if (!parsed.success) {
    throw new UnrecoverableError(`Invalid booking.expire payload: ${parsed.error.message}`);
  }

  return expirePendingBooking(db, parsed.data.bookingId, options);
}

/** Creates the BullMQ worker processing `booking.expire` jobs on the `maintenance` queue. */
export function createBookingExpiryWorker(options: {
  db: DbExecutor;
  connection: ConnectionOptions | Redis;
  logger: Logger;
  concurrency?: number;
}): Worker {
  const worker = new Worker(
    QUEUE_NAME.MAINTENANCE,
    async (job: Job) => {
      await processMaintenanceBookingJob(job.name, job.data, options.db, {
        logger: options.logger,
      });
    },
    {
      connection: options.connection as ConnectionOptions,
      concurrency: options.concurrency ?? 5,
    },
  );

  worker.on("failed", (job, err) => {
    options.logger.error(
      {
        queue: QUEUE_NAME.MAINTENANCE,
        jobId: job?.id,
        jobName: job?.name,
        attemptsMade: job?.attemptsMade,
        err: err.message,
      },
      "booking expiry job failed",
    );
  });

  worker.on("error", (err) => {
    options.logger.error({ queue: QUEUE_NAME.MAINTENANCE, err }, "booking expiry worker error");
  });

  return worker;
}
