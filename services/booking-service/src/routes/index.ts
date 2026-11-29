import { authorize, createAuthenticate, validate, type Logger } from "@hotel/service-kit";
import { createBookingSchema } from "@hotel/shared";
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

  return router;
}
