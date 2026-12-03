import {
  closeAllQueues,
  createLogger,
  createPool,
  createRedis,
  gracefulShutdown,
  initSentry,
} from "@hotel/service-kit";
import { createApp } from "./app";
import { getEnv, loadRootEnv } from "./config/env";

function start(): void {
  loadRootEnv();
  const env = getEnv();
  initSentry({ serviceName: "booking-service", environment: env.NODE_ENV });
  const logger = createLogger("booking-service", { level: env.LOG_LEVEL });
  const pool = createPool({
    connectionString: env.DATABASE_URL,
    schema: "bookings",
    logger,
  });
  const redis = createRedis(env.REDIS_URL, { logger });

  const app = createApp({
    db: pool,
    redis,
    trustProxy: env.trustProxy,
    allowedOrigins: env.ALLOWED_ORIGINS,
    logger,
    jwtAccessSecret: env.JWT_ACCESS_SECRET,
    internalKey: env.INTERNAL_KEY,
    paymentWebhookSecret: env.PAYMENT_WEBHOOK_SECRET,
    roomServiceUrl: env.ROOM_SERVICE_URL,
    isProduction: env.NODE_ENV === "production",
    enableDevPayment: env.enableDevPayment,
  });

  const server = app.listen(env.port, () => {
    logger.info({ port: env.port, trustProxy: env.trustProxy }, "booking-service listening");
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    logger.error(
      { port: env.port, code: error.code, error: error.message },
      error.code === "EADDRINUSE"
        ? "booking-service port already in use"
        : "booking-service server error",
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
