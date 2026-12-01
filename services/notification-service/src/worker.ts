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
import { createMailer } from "./services/mailer";
import { createPushService } from "./services/pushService";
import { createNotificationWorker } from "./workers/notificationProcessor";

function startWorker(): void {
  loadRootEnv();
  const env = getEnv();
  initSentry({ serviceName: "notification-worker", environment: env.NODE_ENV });
  const logger = createLogger("notification-worker", { level: env.LOG_LEVEL });

  const pool = env.DATABASE_URL
    ? createPool({
        connectionString: env.DATABASE_URL,
        schema: "notifications",
        logger,
      })
    : null;

  const pushService = pool
    ? createPushService({
        db: pool,
        vapidConfig: {
          publicKey: env.VAPID_PUBLIC_KEY,
          privateKey: env.VAPID_PRIVATE_KEY,
          subject: env.VAPID_SUBJECT,
        },
        logger,
      })
    : undefined;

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
    pushService,
    logger,
  });

  logger.info(
    {
      smtpHost: env.SMTP_HOST,
      smtpPort: env.SMTP_PORT,
      webPushEnabled: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && pool),
    },
    "notification-service workers started",
  );

  // Wait for in-flight jobs to finish before closing queues, DB pool, mailer, and Redis connection.
  gracefulShutdown(
    null,
    [
      () => notificationWorker.close(),
      () => closeAllQueues(),
      ...(pool ? [() => pool.end()] : []),
      () => mailer.close(),
      () => connection.quit().catch(() => connection.disconnect()),
    ],
    { logger },
  );
}

startWorker();
