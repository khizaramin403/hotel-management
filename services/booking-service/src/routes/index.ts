import { authorize, createAuthenticate, validate, type Logger } from "@hotel/service-kit";
import {
  bookingsQuerySchema,
  createBookingSchema,
  idParamSchema,
  reportQuerySchema,
  setStatusSchema,
  simulatePaymentSchema,
} from "@hotel/shared";
import express, { Router } from "express";
import { z } from "zod";
import { createBookingController, type BookingController } from "../controllers/bookingController";
import { requireIdempotencyKey } from "../middleware/idempotencyKey";
import type { DbExecutor } from "../models/types";
import type { BookingLifecycleHooks } from "../services/bookingHooks";
import { createBookingService } from "../services/bookingService";
import type { RoomClient } from "../services/roomClient";

const paymentIdParamSchema = z.object({
  paymentId: z.coerce.number().int().positive(),
});

import type { RequestHandler } from "express";
import type Redis from "ioredis";
import { createBookingRateLimiters } from "../middleware/rateLimiters";

const passThrough: RequestHandler = (_req, _res, next) => {
  next();
};

export interface BookingRouterOptions {
  accessSecret?: string;
  roomClient?: RoomClient;
  roomServiceUrl?: string;
  internalKey?: string;
  paymentWebhookSecret?: string;
  hooks?: Partial<BookingLifecycleHooks>;
  redis?: Redis;
  rateLimitPrefix?: string;
  isProduction?: boolean;
  enableDevPayment?: boolean;
  logger?: Logger;
  controller?: BookingController;
}

/** Builds the `/api/v1/bookings` router wired with auth, validation, controller, and service layers. */
export function createBookingRouter(db: DbExecutor, options: BookingRouterOptions = {}): Router {
  const router = Router();
  const isProduction = options.isProduction ?? process.env.NODE_ENV === "production";
  const enableDevPayment =
    options.enableDevPayment ?? (process.env.ENABLE_DEV_PAYMENT === "true" || !isProduction);
  const authenticate = createAuthenticate({ secret: options.accessSecret });
  const redisClient =
    options.redis && typeof options.redis.call === "function" ? options.redis : null;
  const limiters = redisClient
    ? createBookingRateLimiters({
        redis: redisClient,
        prefix: options.rateLimitPrefix,
      })
    : null;
  const bookingController =
    options.controller ??
    createBookingController(
      createBookingService(db, {
        roomClient: options.roomClient,
        roomServiceUrl: options.roomServiceUrl,
        internalKey: options.internalKey,
        paymentWebhookSecret: options.paymentWebhookSecret,
        hooks: options.hooks,
        logger: options.logger,
      }),
    );

  router.post(
    "/",
    authenticate,
    authorize("guest"),
    requireIdempotencyKey,
    validate(createBookingSchema, "body"),
    bookingController.createBooking,
  );

  router.post(
    "/webhooks/payment",
    limiters?.webhookLimiter ?? passThrough,
    express.raw({ type: "*/*", limit: "100kb" }),
    bookingController.handlePaymentWebhook,
  );

  if (enableDevPayment) {
    router.post(
      "/dev/payments/:paymentId/simulate",
      limiters?.webhookLimiter ?? passThrough,
      validate(paymentIdParamSchema, "params"),
      validate(simulatePaymentSchema, "body"),
      bookingController.simulatePayment,
    );
  }

  // Register /my before /:id so "my" is never parsed as a numeric booking ID.
  router.get(
    "/my",
    authenticate,
    authorize("guest"),
    validate(bookingsQuerySchema, "query"),
    bookingController.listMyBookings,
  );

  router.get(
    "/",
    authenticate,
    authorize("staff", "admin"),
    validate(bookingsQuerySchema, "query"),
    bookingController.listBookings,
  );

  // Register /reports/* before /:id so the literal path is not shadowed.
  router.get(
    "/reports/sales",
    authenticate,
    authorize("admin"),
    validate(reportQuerySchema, "query"),
    bookingController.getSalesReport,
  );

  router.get(
    "/reports/occupancy",
    authenticate,
    authorize("admin"),
    validate(reportQuerySchema, "query"),
    bookingController.getOccupancyReport,
  );

  router.get(
    "/:id",
    authenticate,
    authorize("guest", "staff", "admin"),
    validate(idParamSchema, "params"),
    bookingController.getBooking,
  );

  router.post(
    "/:id/pay",
    authenticate,
    authorize("guest"),
    validate(idParamSchema, "params"),
    bookingController.startPayment,
  );

  router.patch(
    "/:id/cancel",
    authenticate,
    authorize("guest", "staff", "admin"),
    validate(idParamSchema, "params"),
    bookingController.cancelBooking,
  );

  router.patch(
    "/:id/status",
    authenticate,
    authorize("staff", "admin"),
    validate(idParamSchema, "params"),
    validate(setStatusSchema, "body"),
    bookingController.updateBookingStatus,
  );

  return router;
}
