import { getQueue, type Logger } from "@hotel/service-kit";
import {
  JOB_NAME,
  QUEUE_NAME,
  type Booking,
  type BookingCancelledJobPayload,
  type BookingConfirmedJobPayload,
  type BookingExpireJobPayload,
  type MaintenanceJobName,
  type NotificationJobName,
} from "@hotel/shared";
import type { ConnectionOptions, JobsOptions, Queue } from "bullmq";
import type Redis from "ioredis";

export const PENDING_EXPIRY_MS = 15 * 60 * 1000;

export function buildExpireJobId(bookingId: number): string {
  return `expire-${bookingId}`;
}

export interface BookingHookEmailContext {
  guestEmail?: string | null;
}

export interface NotificationsQueueLike {
  add(
    name: NotificationJobName,
    data: BookingConfirmedJobPayload | BookingCancelledJobPayload,
    opts?: JobsOptions,
  ): Promise<unknown>;
}

export interface MaintenanceQueueLike {
  add(
    name: MaintenanceJobName,
    data: BookingExpireJobPayload,
    opts?: JobsOptions,
  ): Promise<unknown>;
  remove(jobId: string): Promise<number>;
}

export interface BookingLifecycleHooks {
  onBookingCreated?(booking: Booking): Promise<void> | void;
  onBookingConfirmed(booking: Booking, context?: BookingHookEmailContext): Promise<void> | void;
  onBookingCancelled(booking: Booking, context?: BookingHookEmailContext): Promise<void> | void;
  onBookingPaidOrCancelled?(bookingId: number): Promise<void> | void;
}

export interface CreateBookingHooksOptions {
  notificationsQueue?: NotificationsQueueLike;
  maintenanceQueue?: MaintenanceQueueLike;
  redisUrl?: string;
  connection?: ConnectionOptions | Redis;
  logger?: Logger;
}

/** Creates BullMQ-backed lifecycle hooks for booking confirmation, cancellation, and 15-min expiry. */
export function createBookingHooks(
  options: CreateBookingHooksOptions = {},
): BookingLifecycleHooks {
  let resolvedNotificationsQueue: NotificationsQueueLike | null =
    options.notificationsQueue ?? null;
  let resolvedMaintenanceQueue: MaintenanceQueueLike | null =
    options.maintenanceQueue ?? null;

  const getNotificationsQueue = (): NotificationsQueueLike => {
    if (!resolvedNotificationsQueue) {
      resolvedNotificationsQueue = getQueue(QUEUE_NAME.NOTIFICATIONS, {
        redisUrl: options.redisUrl,
        connection: options.connection,
        logger: options.logger,
      }) as unknown as Queue;
    }
    return resolvedNotificationsQueue;
  };

  const getMaintenanceQueue = (): MaintenanceQueueLike => {
    if (!resolvedMaintenanceQueue) {
      resolvedMaintenanceQueue = getQueue(QUEUE_NAME.MAINTENANCE, {
        redisUrl: options.redisUrl,
        connection: options.connection,
        logger: options.logger,
      }) as unknown as Queue;
    }
    return resolvedMaintenanceQueue;
  };

  return {
    async onBookingCreated(booking: Booking): Promise<void> {
      try {
        await getMaintenanceQueue().add(
          JOB_NAME.BOOKING_EXPIRE,
          { bookingId: booking.id },
          {
            delay: PENDING_EXPIRY_MS,
            jobId: buildExpireJobId(booking.id),
          },
        );
      } catch (err: unknown) {
        options.logger?.error({ err, bookingId: booking.id }, "failed enqueueing booking.expire job");
      }
    },

    async onBookingConfirmed(
      booking: Booking,
      context: BookingHookEmailContext = {},
    ): Promise<void> {
      const payload: BookingConfirmedJobPayload = {
        bookingId: booking.id,
        userId: booking.userId,
        guestName: booking.guestName,
        ...(context.guestEmail ? { guestEmail: context.guestEmail } : {}),
        roomNumber: booking.roomNumber,
        roomType: booking.roomType,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        nights: booking.nights,
        totalPrice: booking.totalPrice,
      };

      try {
        await getNotificationsQueue().add(JOB_NAME.BOOKING_CONFIRMED, payload);
      } catch (err: unknown) {
        options.logger?.error(
          { err, bookingId: booking.id },
          "failed enqueueing booking.confirmed job",
        );
      }
    },

    async onBookingCancelled(
      booking: Booking,
      context: BookingHookEmailContext = {},
    ): Promise<void> {
      const payload: BookingCancelledJobPayload = {
        bookingId: booking.id,
        userId: booking.userId,
        guestName: booking.guestName,
        ...(context.guestEmail ? { guestEmail: context.guestEmail } : {}),
        roomNumber: booking.roomNumber,
        roomType: booking.roomType,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        totalPrice: booking.totalPrice,
        refunded: booking.payment?.status === "refunded",
      };

      try {
        await getNotificationsQueue().add(JOB_NAME.BOOKING_CANCELLED, payload);
      } catch (err: unknown) {
        options.logger?.error(
          { err, bookingId: booking.id },
          "failed enqueueing booking.cancelled job",
        );
      }
    },

    async onBookingPaidOrCancelled(bookingId: number): Promise<void> {
      try {
        await getMaintenanceQueue().remove(buildExpireJobId(bookingId));
      } catch (err: unknown) {
        options.logger?.error(
          { err, bookingId },
          "failed removing delayed booking.expire job",
        );
      }
    },
  };
}

let lazyDefaultHooks: BookingLifecycleHooks | null = null;

function getDefaultQueueHooks(): BookingLifecycleHooks {
  if (!lazyDefaultHooks) {
    lazyDefaultHooks = createBookingHooks();
  }
  return lazyDefaultHooks;
}

/** Enqueues `booking.confirmed` onto the `notifications` BullMQ queue. */
export async function onBookingConfirmed(
  booking: Booking,
  context?: BookingHookEmailContext,
): Promise<void> {
  if (process.env.NODE_ENV === "test") {
    return;
  }
  await getDefaultQueueHooks().onBookingConfirmed(booking, context);
}

/** Enqueues `booking.cancelled` onto the `notifications` BullMQ queue. */
export async function onBookingCancelled(
  booking: Booking,
  context?: BookingHookEmailContext,
): Promise<void> {
  if (process.env.NODE_ENV === "test") {
    return;
  }
  await getDefaultQueueHooks().onBookingCancelled(booking, context);
}

export const defaultBookingHooks: BookingLifecycleHooks = {
  onBookingCreated: async (booking: Booking) => {
    if (process.env.NODE_ENV === "test") {
      return;
    }
    await getDefaultQueueHooks().onBookingCreated?.(booking);
  },
  onBookingConfirmed,
  onBookingCancelled,
  onBookingPaidOrCancelled: async (bookingId: number) => {
    if (process.env.NODE_ENV === "test") {
      return;
    }
    await getDefaultQueueHooks().onBookingPaidOrCancelled?.(bookingId);
  },
};
