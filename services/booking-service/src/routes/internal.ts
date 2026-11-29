import { internalOnly, validate, type Logger } from "@hotel/service-kit";
import { availabilityQuerySchema } from "@hotel/shared";
import { Router } from "express";
import { createBookingController, type BookingController } from "../controllers/bookingController";
import type { DbExecutor } from "../models/types";
import type { BookingLifecycleHooks } from "../services/bookingHooks";
import { createBookingService } from "../services/bookingService";
import type { RoomClient } from "../services/roomClient";

export interface InternalBookingRouterOptions {
  internalKey?: string;
  roomClient?: RoomClient;
  roomServiceUrl?: string;
  paymentWebhookSecret?: string;
  hooks?: Partial<BookingLifecycleHooks>;
  logger?: Logger;
  controller?: BookingController;
}

/** Builds the `/internal` router for `booking-service` guarded by `x-internal-key`. */
export function createInternalBookingRouter(
  db: DbExecutor,
  options: InternalBookingRouterOptions = {},
): Router {
  const router = Router();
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

  router.use(internalOnly(options.internalKey));

  router.post(
    "/availability",
    validate(availabilityQuerySchema, "body"),
    bookingController.getUnavailableRoomIds,
  );

  return router;
}
