import {
  closeAllQueues,
  createLogger,
  createPool,
  createQueueConnection,
  createRedis,
  getQueue,
} from "@hotel/service-kit";
import { getEnv, loadRootEnv } from "./config/env";
import { createRoomCache } from "./services/cache";
import { createImageResizeWorker, IMAGE_RESIZE_QUEUE_NAME } from "./services/imageResizeService";
import { createS3ImageStorage } from "./services/s3Storage";

function startWorker(): void {
  loadRootEnv();
  const env = getEnv();
  const logger = createLogger("room-worker", { level: env.LOG_LEVEL });

  const pool = createPool({
    connectionString: env.DATABASE_URL,
    schema: "rooms",
    logger,
  });
  const cacheRedis = createRedis(env.REDIS_URL, { logger });
  const queueConnection = createQueueConnection(env.REDIS_URL, logger);

  const cache = createRoomCache({ redis: cacheRedis, logger });
  const imageStorage = createS3ImageStorage({
    endpoint: env.S3_ENDPOINT,
    bucket: env.S3_BUCKET,
    region: env.S3_REGION,
    accessKey: env.S3_ACCESS_KEY,
    secretKey: env.S3_SECRET_KEY,
  });

  getQueue(IMAGE_RESIZE_QUEUE_NAME, { redisUrl: env.REDIS_URL, logger });

  const worker = createImageResizeWorker({
    connection: queueConnection,
    db: pool,
    imageStorage,
    cache,
    logger,
  });

  logger.info(
    {
      queue: IMAGE_RESIZE_QUEUE_NAME,
      s3Bucket: env.S3_BUCKET,
    },
    "room-service image resize worker started",
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "room-worker shutting down");

    const forceTimer = setTimeout(() => {
      logger.error("room-worker shutdown timed out; forcing exit");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    // Wait for active sharp resize jobs before closing DB pool and Redis clients.
    await worker.close().catch((err: unknown) => {
      logger.error({ err }, "error closing room worker");
    });

    await Promise.allSettled([
      closeAllQueues(),
      pool.end(),
      cacheRedis.quit().catch(() => cacheRedis.disconnect()),
    ]);

    await queueConnection.quit().catch(() => {
      queueConnection.disconnect();
    });

    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

startWorker();
