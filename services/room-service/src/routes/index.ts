import { validate, type Logger } from "@hotel/service-kit";
import { idParamSchema, roomsQuerySchema } from "@hotel/shared";
import { Router } from "express";
import type Redis from "ioredis";
import { createRoomController } from "../controllers/roomController";
import { createOptionalAuthenticate } from "../middleware/optionalAuth";
import type { DbExecutor } from "../models/types";
import { createRoomService } from "../services/roomService";

export interface RoomRouterOptions {
  accessSecret?: string;
  imageBaseUrl?: string;
  redis?: Redis;
  logger?: Logger;
  cachePrefix?: string;
  isProduction?: boolean;
}

/** Builds the `/api/v1/rooms` router wired with validation, optional auth, controller, and service layers. */
export function createRoomRouter(db: DbExecutor, options: RoomRouterOptions = {}): Router {
  const router = Router();
  const optionalAuth = createOptionalAuthenticate({ secret: options.accessSecret });
  const roomService = createRoomService(db, {
    imageBaseUrl: options.imageBaseUrl,
    redis: options.redis,
    logger: options.logger,
    cachePrefix: options.cachePrefix,
  });
  const roomController = createRoomController(roomService, {
    isProduction: options.isProduction,
  });

  router.get("/", optionalAuth, validate(roomsQuerySchema, "query"), roomController.listRooms);
  router.get("/:id", optionalAuth, validate(idParamSchema, "params"), roomController.getRoom);

  return router;
}
