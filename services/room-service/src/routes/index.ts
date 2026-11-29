import { authorize, createAuthenticate, validate, type Logger } from "@hotel/service-kit";
import {
  availabilityQuerySchema,
  createRoomSchema,
  idParamSchema,
  roomsQuerySchema,
  updateRoomSchema,
} from "@hotel/shared";
import { Router } from "express";
import type Redis from "ioredis";
import { createRoomController, type RoomController } from "../controllers/roomController";
import { createOptionalAuthenticate } from "../middleware/optionalAuth";
import type { DbExecutor } from "../models/types";
import type { BookingClient } from "../services/bookingClient";
import { createRoomService } from "../services/roomService";

export interface RoomRouterOptions {
  accessSecret?: string;
  imageBaseUrl?: string;
  bookingClient?: BookingClient;
  bookingServiceUrl?: string;
  internalKey?: string;
  redis?: Redis;
  logger?: Logger;
  cachePrefix?: string;
  isProduction?: boolean;
  controller?: RoomController;
}

/** Builds the `/api/v1/rooms` router wired with validation, auth, controller, and service layers. */
export function createRoomRouter(db: DbExecutor, options: RoomRouterOptions = {}): Router {
  const router = Router();
  const optionalAuth = createOptionalAuthenticate({ secret: options.accessSecret });
  const authenticate = createAuthenticate({ secret: options.accessSecret });
  const roomController =
    options.controller ??
    createRoomController(
      createRoomService(db, {
        imageBaseUrl: options.imageBaseUrl,
        bookingClient: options.bookingClient,
        bookingServiceUrl: options.bookingServiceUrl,
        internalKey: options.internalKey,
        redis: options.redis,
        logger: options.logger,
        cachePrefix: options.cachePrefix,
      }),
      { isProduction: options.isProduction },
    );

  router.get("/", optionalAuth, validate(roomsQuerySchema, "query"), roomController.listRooms);
  router.get(
    "/:id/availability",
    validate(idParamSchema, "params"),
    validate(availabilityQuerySchema, "query"),
    roomController.getRoomAvailability,
  );
  router.get("/:id", optionalAuth, validate(idParamSchema, "params"), roomController.getRoom);

  router.post(
    "/",
    authenticate,
    authorize("admin"),
    validate(createRoomSchema, "body"),
    roomController.createRoom,
  );
  router.patch(
    "/:id",
    authenticate,
    authorize("admin"),
    validate(idParamSchema, "params"),
    validate(updateRoomSchema, "body"),
    roomController.updateRoom,
  );
  router.delete(
    "/:id",
    authenticate,
    authorize("admin"),
    validate(idParamSchema, "params"),
    roomController.deleteRoom,
  );

  return router;
}
