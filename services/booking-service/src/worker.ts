import {
  closeAllQueues,
  createLogger,
  createPool,
  createQueueConnection,
  getQueue,
  gracefulShutdown,
  initSentry,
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
  initSentry({ serviceName: "booking-worker", environment: env.NODE_ENV });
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

  gracefulShutdown(
    null,
    [
      () => worker.close(),
      () => closeAllQueues(),
      () => connection.quit().catch(() => connection.disconnect()),
      () => pool.end(),
    ],
    {
      logger,
      beforeServerClose: () => {
        clearInterval(sweepTimer);
      },
    },
  );
}

startWorker();
