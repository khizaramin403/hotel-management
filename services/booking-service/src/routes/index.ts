import { authorize, createAuthenticate, validate, type Logger } from "@hotel/service-kit";
import {
  bookingsQuerySchema,
  createBookingSchema,
  idParamSchema,
  setStatusSchema,
} from "@hotel/shared";
import { Router } from "express";
import { createBookingController } from "../controllers/bookingController";
import { requireIdempotencyKey } from "../middleware/idempotencyKey";
import type { DbExecutor } from "../models/types";
import { createBookingService } from "../services/bookingService";
import type { RoomClient } from "../services/roomClient";

export interface BookingRouterOptions {
  accessSecret?: string;
  roomClient?: RoomClient;
  roomServiceUrl?: string;
  internalKey?: string;
  logger?: Logger;
}

/** Builds the `/api/v1/bookings` router wired with auth, validation, controller, and service layers. */
export function createBookingRouter(db: DbExecutor, options: BookingRouterOptions = {}): Router {
  const router = Router();
  const authenticate = createAuthenticate({ secret: options.accessSecret });
  const bookingService = createBookingService(db, {
    roomClient: options.roomClient,
    roomServiceUrl: options.roomServiceUrl,
    internalKey: options.internalKey,
    logger: options.logger,
  });
  const bookingController = createBookingController(bookingService);

  router.post(
    "/",
    authenticate,
    authorize("guest"),
    requireIdempotencyKey,
    validate(createBookingSchema, "body"),
    bookingController.createBooking,
  );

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

  router.get(
    "/:id",
    authenticate,
    authorize("guest", "staff", "admin"),
    validate(idParamSchema, "params"),
    bookingController.getBooking,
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
