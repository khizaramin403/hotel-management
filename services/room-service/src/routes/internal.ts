import { internalOnly, validate } from "@hotel/service-kit";
import { idParamSchema } from "@hotel/shared";
import { Router } from "express";
import { createRoomController, type RoomController } from "../controllers/roomController";
import type { DbExecutor } from "../models/types";
import { createRoomService } from "../services/roomService";

export interface InternalRoomRouterOptions {
  internalKey?: string;
  imageBaseUrl?: string;
  controller?: RoomController;
}

/** Builds the `/internal/rooms` router guarded by `x-internal-key`. */
export function createInternalRoomRouter(
  db: DbExecutor,
  options: InternalRoomRouterOptions = {},
): Router {
  const router = Router();
  const roomController =
    options.controller ??
    createRoomController(createRoomService(db, { imageBaseUrl: options.imageBaseUrl }));

  router.use(internalOnly(options.internalKey));

  // Register /count before /:id so "count" is never matched as a room ID.
  router.get("/count", roomController.getActiveCount);
  router.get("/:id", validate(idParamSchema, "params"), roomController.getInternalRoom);

  return router;
}
