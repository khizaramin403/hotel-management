import {
  closeAllQueues,
  createLogger,
  getQueue,
  gracefulShutdown,
} from "@hotel/service-kit";
import { QUEUE_NAME } from "@hotel/shared";
import { createApp } from "./app";
import { getEnv, loadRootEnv } from "./config/env";

function start(): void {
  loadRootEnv();
  const env = getEnv();
  const logger = createLogger("notification-service", { level: env.LOG_LEVEL });

  // Register BullMQ queues with configured retry/retention defaults.
  getQueue(QUEUE_NAME.NOTIFICATIONS, { redisUrl: env.REDIS_URL, logger });
  getQueue(QUEUE_NAME.MAINTENANCE, { redisUrl: env.REDIS_URL, logger });

  const app = createApp({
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
    void closeAllQueues().finally(() => process.exit(1));
  });

  gracefulShutdown(server, [() => closeAllQueues()], { logger });
}

start();
