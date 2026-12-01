import { authorize, createAuthenticate, validate, type Logger } from "@hotel/service-kit";
import {
  availabilityQuerySchema,
  createRoomSchema,
  idParamSchema,
  roomsQuerySchema,
  saveImageSchema,
  updateRoomImageSchema,
  updateRoomSchema,
  uploadUrlSchema,
} from "@hotel/shared";
import { Router } from "express";
import type Redis from "ioredis";
import { z } from "zod";
import { createRoomController, type RoomController } from "../controllers/roomController";
import { createOptionalAuthenticate } from "../middleware/optionalAuth";
import type { DbExecutor } from "../models/types";
import type { BookingClient } from "../services/bookingClient";
import { createRoomService } from "../services/roomService";
import type { ImageStorage, S3StorageConfig } from "../services/s3Storage";

const roomImageParamSchema = z.object({
  id: z.coerce.number().int().positive(),
  imageId: z.coerce.number().int().positive(),
});

export interface RoomRouterOptions {
  accessSecret?: string;
  imageBaseUrl?: string;
  imageStorage?: ImageStorage;
  s3Config?: Partial<S3StorageConfig>;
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
        imageStorage: options.imageStorage,
        s3Config: options.s3Config,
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

  router.post(
    "/:id/images/upload-url",
    authenticate,
    authorize("admin"),
    validate(idParamSchema, "params"),
    validate(uploadUrlSchema, "body"),
    roomController.createImageUploadUrl,
  );
  router.post(
    "/:id/images",
    authenticate,
    authorize("admin"),
    validate(idParamSchema, "params"),
    validate(saveImageSchema, "body"),
    roomController.saveRoomImage,
  );
  router.patch(
    "/:id/images/:imageId",
    authenticate,
    authorize("admin"),
    validate(roomImageParamSchema, "params"),
    validate(updateRoomImageSchema, "body"),
    roomController.setRoomImageCover,
  );
  router.delete(
    "/:id/images/:imageId",
    authenticate,
    authorize("admin"),
    validate(roomImageParamSchema, "params"),
    roomController.deleteRoomImage,
  );

  return router;
}
