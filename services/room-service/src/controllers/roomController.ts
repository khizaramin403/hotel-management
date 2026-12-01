import { created, ok } from "@hotel/service-kit";
import type {
  AvailabilityQuery,
  CreateRoomInput,
  IdParam,
  RoomsQuery,
  SaveImageInput,
  UpdateRoomInput,
  UploadUrlInput,
} from "@hotel/shared";
import type { Request, Response } from "express";
import type { RoomService } from "../services/roomService";

export interface RoomImageParams {
  id: number;
  imageId: number;
}

export interface RoomController {
  listRooms(req: Request, res: Response): Promise<void>;
  getRoom(req: Request, res: Response): Promise<void>;
  getRoomAvailability(req: Request, res: Response): Promise<void>;
  createRoom(req: Request, res: Response): Promise<void>;
  updateRoom(req: Request, res: Response): Promise<void>;
  deleteRoom(req: Request, res: Response): Promise<void>;
  createImageUploadUrl(req: Request, res: Response): Promise<void>;
  saveRoomImage(req: Request, res: Response): Promise<void>;
  setRoomImageCover(req: Request, res: Response): Promise<void>;
  deleteRoomImage(req: Request, res: Response): Promise<void>;
  getInternalRoom(req: Request, res: Response): Promise<void>;
  getActiveCount(req: Request, res: Response): Promise<void>;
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
      if (result.availabilityUnknown) {
        res.setHeader("x-availability", "unknown");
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

    async getRoomAvailability(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      const query = req.query as unknown as AvailabilityQuery;
      const availability = await roomService.getRoomAvailability(id, query);
      ok(res, availability);
    },

    async createRoom(req: Request, res: Response): Promise<void> {
      const input = req.body as CreateRoomInput;
      const room = await roomService.createRoom(input);
      created(res, room);
    },

    async updateRoom(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      const input = req.body as UpdateRoomInput;
      const room = await roomService.updateRoom(id, input);
      ok(res, room);
    },

    async deleteRoom(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      await roomService.deleteRoom(id);
      res.status(204).send();
    },

    async createImageUploadUrl(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      const input = req.body as UploadUrlInput;
      const result = await roomService.createImageUploadUrl(id, input);
      ok(res, result);
    },

    async saveRoomImage(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      const input = req.body as SaveImageInput;
      const image = await roomService.saveRoomImage(id, input);
      created(res, image);
    },

    async setRoomImageCover(req: Request, res: Response): Promise<void> {
      const { id, imageId } = req.params as unknown as RoomImageParams;
      const image = await roomService.setRoomImageCover(id, imageId);
      ok(res, image);
    },

    async deleteRoomImage(req: Request, res: Response): Promise<void> {
      const { id, imageId } = req.params as unknown as RoomImageParams;
      await roomService.deleteRoomImage(id, imageId);
      res.status(204).send();
    },

    async getInternalRoom(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      const room = await roomService.getInternalRoomById(id);
      ok(res, room);
    },

    async getActiveCount(_req: Request, res: Response): Promise<void> {
      const activeRooms = await roomService.countActiveRooms();
      ok(res, { activeRooms });
    },
  };
}
