import { NotFoundError } from "@hotel/service-kit";
import type { PaginationMeta, Role, Room, RoomDetail, RoomsQuery } from "@hotel/shared";
import { roomModel, type ListRoomsFilters, type RoomLookupOptions } from "../models/roomModel";
import type { DbExecutor } from "../models/types";

export interface RoomServiceRoomRepo {
  list(
    db: DbExecutor,
    filters?: ListRoomsFilters,
  ): Promise<{ items: Room[]; meta: PaginationMeta }>;
  findById(db: DbExecutor, id: number, options?: RoomLookupOptions): Promise<RoomDetail | null>;
}

export interface RoomServiceOptions {
  rooms?: Partial<RoomServiceRoomRepo>;
  imageBaseUrl?: string;
}

export interface RoomService {
  listRooms(query: RoomsQuery, callerRole?: Role): Promise<{ items: Room[]; meta: PaginationMeta }>;
  getRoomById(id: number, callerRole?: Role): Promise<RoomDetail>;
}

/** Creates the room business-logic service using the provided database executor and repository. */
export function createRoomService(db: DbExecutor, options: RoomServiceOptions = {}): RoomService {
  const rooms: RoomServiceRoomRepo = { ...roomModel, ...options.rooms };
  const imageBaseUrl = options.imageBaseUrl;

  return {
    listRooms(
      query: RoomsQuery,
      callerRole?: Role,
    ): Promise<{ items: Room[]; meta: PaginationMeta }> {
      const isAdmin = callerRole === "admin";
      const includeInactive = isAdmin && query.includeInactive === true;
      const isActive = includeInactive ? query.isActive : undefined;

      // checkIn/checkOut are validated at the route boundary; date availability filtering arrives in step 5.10.
      return rooms.list(db, {
        type: query.type,
        minPrice: query.minPrice,
        maxPrice: query.maxPrice,
        guests: query.guests,
        sort: query.sort,
        q: query.q,
        includeInactive,
        isActive,
        page: query.page,
        limit: query.limit,
        imageBaseUrl,
      });
    },

    async getRoomById(id: number, callerRole?: Role): Promise<RoomDetail> {
      const isAdmin = callerRole === "admin";
      const room = await rooms.findById(db, id, {
        includeInactive: isAdmin,
        imageBaseUrl,
      });

      if (!room) {
        throw new NotFoundError("Room not found");
      }

      return room;
    },
  };
}
