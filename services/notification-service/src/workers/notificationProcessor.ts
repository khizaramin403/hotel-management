import { type Logger } from "@hotel/service-kit";
import {
  JOB_NAME,
  QUEUE_NAME,
  bookingCancelledJobSchema,
  bookingConfirmedJobSchema,
  bookingExpireJobSchema,
  chatMessageJobSchema,
  imageResizeJobSchema,
} from "@hotel/shared";
import { UnrecoverableError, Worker, type ConnectionOptions, type Job } from "bullmq";
import type Redis from "ioredis";
import type { PushService } from "../services/pushService";
import type { Mailer } from "../services/mailer";
import {
  renderBookingCancelledEmail,
  renderBookingConfirmedEmail,
} from "../templates/emailTemplates";

export interface NotificationProcessorDeps {
  mailer: Mailer;
  logger: Logger;
  pushService?: PushService;
}

export interface MaintenanceProcessorDeps {
  logger: Logger;
}

function parseOrUnrecoverable<T>(
  schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false; error: { message: string } } },
  data: unknown,
  jobName: string,
): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new UnrecoverableError(`Invalid payload for job ${jobName}: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Processes a single job from the `notifications` queue. */
export async function processNotificationJob(
  jobName: string,
  rawData: unknown,
  deps: NotificationProcessorDeps,
): Promise<void> {
  switch (jobName) {
    case JOB_NAME.BOOKING_CONFIRMED: {
      const payload = parseOrUnrecoverable(bookingConfirmedJobSchema, rawData, jobName);
      if (!payload.guestEmail) {
        deps.logger.warn(
          { jobName, bookingId: payload.bookingId },
          "skipping confirmation email: missing guestEmail",
        );
      } else {
        const rendered = renderBookingConfirmedEmail(payload);
        await deps.mailer.sendMail({
          to: payload.guestEmail,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
        });
        deps.logger.info(
          { jobName, bookingId: payload.bookingId, userId: payload.userId },
          "sent booking confirmation email",
        );
      }

      if (deps.pushService) {
        try {
          await deps.pushService.sendPushToUser(payload.userId, {
            title: "Booking confirmed - Grand Hotel",
            body: `Booking BK-${payload.bookingId} (${payload.roomType} ${payload.roomNumber}) is confirmed.`,
            url: "/my-bookings",
            tag: `booking-${payload.bookingId}`,
          });
        } catch (err: unknown) {
          deps.logger.error(
            { err, jobName, bookingId: payload.bookingId, userId: payload.userId },
            "failed sending booking confirmation push",
          );
        }
      }
      return;
    }

    case JOB_NAME.BOOKING_CANCELLED: {
      const payload = parseOrUnrecoverable(bookingCancelledJobSchema, rawData, jobName);
      if (!payload.guestEmail) {
        deps.logger.warn(
          { jobName, bookingId: payload.bookingId },
          "skipping cancellation email: missing guestEmail",
        );
        return;
      }
      const rendered = renderBookingCancelledEmail(payload);
      await deps.mailer.sendMail({
        to: payload.guestEmail,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      });
      deps.logger.info(
        { jobName, bookingId: payload.bookingId, userId: payload.userId },
        "sent booking cancellation email",
      );
      return;
    }

    case JOB_NAME.CHAT_MESSAGE: {
      const payload = parseOrUnrecoverable(chatMessageJobSchema, rawData, jobName);
      if (deps.pushService) {
        const targetUrl = payload.senderRole === "guest" ? "/dashboard/chat" : "/chat";
        const summary = await deps.pushService.sendPushToUser(payload.recipientUserId, {
          title: `New message from ${payload.senderName}`,
          body: payload.textPreview,
          url: targetUrl,
          tag: `chat-${payload.conversationId}`,
        });
        if (summary.failed > 0 && summary.sent === 0 && summary.lastError) {
          throw summary.lastError;
        }
      }
      deps.logger.info(
        {
          jobName,
          conversationId: payload.conversationId,
          messageId: payload.messageId,
          recipientUserId: payload.recipientUserId,
        },
        "processed chat.message notification job",
      );
      return;
    }

    default: {
      deps.logger.warn({ jobName }, "ignoring unknown notification job");
    }
  }
}

/** Processes a single job from the `maintenance` queue. */
export async function processMaintenanceJob(
  jobName: string,
  rawData: unknown,
  deps: MaintenanceProcessorDeps,
): Promise<void> {
  switch (jobName) {
    case JOB_NAME.BOOKING_EXPIRE: {
      const payload = parseOrUnrecoverable(bookingExpireJobSchema, rawData, jobName);
      deps.logger.info({ jobName, bookingId: payload.bookingId }, "processed booking.expire job");
      return;
    }

    case JOB_NAME.IMAGE_RESIZE: {
      const payload = parseOrUnrecoverable(imageResizeJobSchema, rawData, jobName);
      deps.logger.info(
        { jobName, roomId: payload.roomId, imageId: payload.imageId, key: payload.key },
        "processed image.resize job",
      );
      return;
    }

    default: {
      deps.logger.warn({ jobName }, "ignoring unknown maintenance job");
    }
  }
}

export interface CreateWorkerOptions {
  connection: ConnectionOptions | Redis;
  logger: Logger;
  concurrency?: number;
}

export interface CreateNotificationWorkerOptions extends CreateWorkerOptions {
  mailer: Mailer;
  pushService?: PushService;
}

/** Creates the BullMQ worker listening on the `notifications` queue. */
export function createNotificationWorker(
  options: CreateNotificationWorkerOptions,
): Worker {
  const worker = new Worker(
    QUEUE_NAME.NOTIFICATIONS,
    async (job: Job) => {
      await processNotificationJob(job.name, job.data, {
        mailer: options.mailer,
        logger: options.logger,
        pushService: options.pushService,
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
        queue: QUEUE_NAME.NOTIFICATIONS,
        jobId: job?.id,
        jobName: job?.name,
        attemptsMade: job?.attemptsMade,
        err: err.message,
      },
      "notification job failed",
    );
  });

  worker.on("error", (err) => {
    options.logger.error({ queue: QUEUE_NAME.NOTIFICATIONS, err }, "notification worker error");
  });

  return worker;
}

/** Creates the BullMQ worker listening on the `maintenance` queue. */
export function createMaintenanceWorker(options: CreateWorkerOptions): Worker {
  const worker = new Worker(
    QUEUE_NAME.MAINTENANCE,
    async (job: Job) => {
      await processMaintenanceJob(job.name, job.data, {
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
      "maintenance job failed",
    );
  });

  worker.on("error", (err) => {
    options.logger.error({ queue: QUEUE_NAME.MAINTENANCE, err }, "maintenance worker error");
  });

  return worker;
}
