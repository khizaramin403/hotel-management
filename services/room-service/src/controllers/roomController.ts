import { ok } from "@hotel/service-kit";
import type { IdParam, RoomsQuery } from "@hotel/shared";
import type { Request, Response } from "express";
import type { RoomService } from "../services/roomService";

export interface RoomController {
  listRooms(req: Request, res: Response): Promise<void>;
  getRoom(req: Request, res: Response): Promise<void>;
}

export interface RoomControllerOptions {
  isProduction?: boolean;
}

/** Creates Express route handlers delegating room operations to `RoomService`. */
export function createRoomController(
  roomService: RoomService,
  options: RoomControllerOptions = {},
): RoomController {
  const isProduction = options.isProduction ?? process.env.NODE_ENV === "production";

  return {
    async listRooms(req: Request, res: Response): Promise<void> {
      const query = req.query as unknown as RoomsQuery;
      const result = await roomService.listRooms(query, req.user?.role);
      if (!isProduction) {
        res.setHeader("x-cache", result.cacheStatus);
      }
      ok(res, result.items, result.meta);
    },

    async getRoom(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      const result = await roomService.getRoomById(id, req.user?.role);
      if (!isProduction) {
        res.setHeader("x-cache", result.cacheStatus);
      }
      ok(res, result.room);
    },
  };
}
