import {
  closeAllQueues,
  createLogger,
  createPool,
  createQueueConnection,
  getQueue,
} from "@hotel/service-kit";
import { QUEUE_NAME } from "@hotel/shared";
import { getEnv, loadRootEnv } from "./config/env";
import {
  createBookingExpiryWorker,
  EXPIRY_SWEEP_INTERVAL_MS,
  sweepExpiredPendingBookings,
} from "./services/bookingExpiryService";

function startWorker(): void {
  loadRootEnv();
  const env = getEnv();
  const logger = createLogger("booking-worker", { level: env.LOG_LEVEL });
  const pool = createPool({
    connectionString: env.DATABASE_URL,
    schema: "bookings",
    logger,
  });
  const connection = createQueueConnection(env.REDIS_URL, logger);

  // Ensure maintenance queue exists with standard retry/removal options.
  getQueue(QUEUE_NAME.MAINTENANCE, { redisUrl: env.REDIS_URL, logger });

  const worker = createBookingExpiryWorker({
    db: pool,
    connection,
    logger,
  });

  const runSweep = async (): Promise<void> => {
    try {
      await sweepExpiredPendingBookings(pool, { logger });
    } catch (err: unknown) {
      logger.error({ err }, "booking expiry safety sweep failed");
    }
  };

  // Run safety sweep immediately on startup and every 5 minutes thereafter.
  void runSweep();
  const sweepTimer = setInterval(() => {
    void runSweep();
  }, EXPIRY_SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  logger.info(
    { sweepIntervalMs: EXPIRY_SWEEP_INTERVAL_MS },
    "booking-service expiry worker started",
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "booking-worker shutting down");
    clearInterval(sweepTimer);

    const forceTimer = setTimeout(() => {
      logger.error("booking-worker shutdown timed out; forcing exit");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    await worker.close().catch((err: unknown) => {
      logger.error({ err }, "error closing booking worker");
    });

    await Promise.allSettled([
      closeAllQueues(),
      connection.quit().catch(() => {
        connection.disconnect();
      }),
      pool.end(),
    ]);
    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

startWorker();
