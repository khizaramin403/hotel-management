import {
  closeAllQueues,
  createLogger,
  createPool,
  createRedis,
  getQueue,
  gracefulShutdown,
  initSentry,
} from "@hotel/service-kit";
import { createApp } from "./app";
import { getEnv, loadRootEnv } from "./config/env";
import { IMAGE_RESIZE_QUEUE_NAME } from "./services/imageResizeService";

function start(): void {
  loadRootEnv();
  const env = getEnv();
  initSentry({ serviceName: "room-service", environment: env.NODE_ENV });
  const logger = createLogger("room-service", { level: env.LOG_LEVEL });
  const pool = createPool({
    connectionString: env.DATABASE_URL,
    schema: "rooms",
    logger,
  });
  const redis = createRedis(env.REDIS_URL, { logger });

  getQueue(IMAGE_RESIZE_QUEUE_NAME, { redisUrl: env.REDIS_URL, logger });

  const app = createApp({
    db: pool,
    redis,
    redisUrl: env.REDIS_URL,
    trustProxy: env.trustProxy,
    allowedOrigins: env.ALLOWED_ORIGINS,
    logger,
    jwtAccessSecret: env.JWT_ACCESS_SECRET,
    internalKey: env.INTERNAL_KEY,
    bookingServiceUrl: env.BOOKING_SERVICE_URL,
    imageBaseUrl: env.IMAGE_BASE_URL,
    s3Config: {
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      region: env.S3_REGION,
      accessKey: env.S3_ACCESS_KEY,
      secretKey: env.S3_SECRET_KEY,
    },
    isProduction: env.NODE_ENV === "production",
  });

  const server = app.listen(env.port, () => {
    logger.info({ port: env.port, trustProxy: env.trustProxy }, "room-service listening");
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    logger.error(
      { port: env.port, code: error.code, error: error.message },
      error.code === "EADDRINUSE"
        ? "room-service port already in use"
        : "room-service server error",
    );
    void Promise.allSettled([closeAllQueues(), pool.end(), redis.quit()]).finally(() =>
      process.exit(1),
    );
  });

  gracefulShutdown(
    server,
    [
      () => closeAllQueues(),
      () => pool.end(),
      () => redis.quit().catch(() => redis.disconnect()),
    ],
    { logger },
  );
}

start();
