import {
  closeAllQueues,
  createLogger,
  createQueueConnection,
  getQueue,
} from "@hotel/service-kit";
import { QUEUE_NAME } from "@hotel/shared";
import { getEnv, loadRootEnv } from "./config/env";
import { createMailer } from "./services/mailer";
import {
  createMaintenanceWorker,
  createNotificationWorker,
} from "./workers/notificationProcessor";

function startWorker(): void {
  loadRootEnv();
  const env = getEnv();
  const logger = createLogger("notification-worker", { level: env.LOG_LEVEL });

  const connection = createQueueConnection(env.REDIS_URL, logger);
  const mailer = createMailer({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    from: env.SMTP_FROM,
  });

  // Ensure queues exist with standard retry & removeOnComplete defaults.
  getQueue(QUEUE_NAME.NOTIFICATIONS, { redisUrl: env.REDIS_URL, logger });
  getQueue(QUEUE_NAME.MAINTENANCE, { redisUrl: env.REDIS_URL, logger });

  const notificationWorker = createNotificationWorker({
    connection,
    mailer,
    logger,
  });
  const maintenanceWorker = createMaintenanceWorker({
    connection,
    logger,
  });

  logger.info(
    { smtpHost: env.SMTP_HOST, smtpPort: env.SMTP_PORT },
    "notification-service workers started",
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "notification-worker shutting down");

    await Promise.allSettled([
      notificationWorker.close(),
      maintenanceWorker.close(),
      closeAllQueues(),
    ]);
    mailer.close();
    await connection.quit().catch(() => {
      connection.disconnect();
    });
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

startWorker();
