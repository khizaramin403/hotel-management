import { ok } from "@hotel/service-kit";
import type { IdParam, RoomsQuery } from "@hotel/shared";
import type { Request, Response } from "express";
import type { RoomService } from "../services/roomService";

export interface RoomController {
  listRooms(req: Request, res: Response): Promise<void>;
  getRoom(req: Request, res: Response): Promise<void>;
}

/** Creates Express route handlers delegating room operations to `RoomService`. */
export function createRoomController(roomService: RoomService): RoomController {
  return {
    async listRooms(req: Request, res: Response): Promise<void> {
      const query = req.query as unknown as RoomsQuery;
      const result = await roomService.listRooms(query, req.user?.role);
      ok(res, result.items, result.meta);
    },

    async getRoom(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      const room = await roomService.getRoomById(id, req.user?.role);
      ok(res, room);
    },
  };
}
