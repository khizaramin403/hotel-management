import {
  closeAllQueues,
  createLogger,
  createPool,
  createRedis,
  getQueue,
  gracefulShutdown,
  initSentry,
} from "@hotel/service-kit";
import { QUEUE_NAME } from "@hotel/shared";
import { createApp } from "./app";
import { getEnv, loadRootEnv } from "./config/env";

function start(): void {
  loadRootEnv();
  const env = getEnv();
  initSentry({ serviceName: "notification-service", environment: env.NODE_ENV });
  const logger = createLogger("notification-service", { level: env.LOG_LEVEL });

  if (!env.DATABASE_URL) {
    logger.error("DATABASE_URL is required to start notification-service");
    process.exit(1);
  }

  const pool = createPool({
    connectionString: env.DATABASE_URL,
    schema: "notifications",
    logger,
  });
  const redis = createRedis(env.REDIS_URL, { logger });

  // Register BullMQ queues with configured retry/retention defaults.
  getQueue(QUEUE_NAME.NOTIFICATIONS, { redisUrl: env.REDIS_URL, logger });
  getQueue(QUEUE_NAME.MAINTENANCE, { redisUrl: env.REDIS_URL, logger });

  const app = createApp({
    db: pool,
    redis,
    jwtAccessSecret: env.JWT_ACCESS_SECRET,
    vapidConfig: {
      publicKey: env.VAPID_PUBLIC_KEY,
      privateKey: env.VAPID_PRIVATE_KEY,
      subject: env.VAPID_SUBJECT,
    },
    trustProxy: env.trustProxy,
    allowedOrigins: env.ALLOWED_ORIGINS,
    logger,
  });

  const server = app.listen(env.port, () => {
    logger.info({ port: env.port, trustProxy: env.trustProxy }, "notification-service listening");
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    logger.error(
      { port: env.port, code: error.code, error: error.message },
      error.code === "EADDRINUSE"
        ? "notification-service port already in use"
        : "notification-service server error",
    );
    void Promise.allSettled([
      closeAllQueues(),
      pool.end(),
      redis.quit().catch(() => redis.disconnect()),
    ]).finally(() => process.exit(1));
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
