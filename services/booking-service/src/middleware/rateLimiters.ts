import { limiter } from "@hotel/service-kit";
import type { RequestHandler } from "express";
import type Redis from "ioredis";

const ONE_MINUTE_MS = 60 * 1000;
const WEBHOOK_MAX_REQUESTS_PER_MINUTE = 60;

export interface BookingRateLimitersOptions {
  redis: Redis;
  prefix?: string;
}

export interface BookingRateLimiters {
  webhookLimiter: RequestHandler;
}

/**
 * Creates Redis-backed rate limiters for public booking endpoints.
 * `passOnStoreError` is enabled so transient Redis issues do not drop payment webhooks.
 */
export function createBookingRateLimiters(
  options: BookingRateLimitersOptions,
): BookingRateLimiters {
  const { redis, prefix } = options;

  return {
    webhookLimiter: limiter({
      name: "bookings:webhook",
      windowMs: ONE_MINUTE_MS,
      max: WEBHOOK_MAX_REQUESTS_PER_MINUTE,
      redis,
      prefix,
      passOnStoreError: true,
    }),
  };
}
