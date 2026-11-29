import { NotFoundError, type Logger } from "@hotel/service-kit";
import type { PaginationMeta, Role, Room, RoomDetail, RoomsQuery } from "@hotel/shared";
import type Redis from "ioredis";
import { roomModel, type ListRoomsFilters, type RoomLookupOptions } from "../models/roomModel";
import type { DbExecutor } from "../models/types";
import {
  createRoomCache,
  ROOM_DETAIL_TTL_SECONDS,
  ROOM_LIST_TTL_SECONDS,
  type RoomCache,
} from "./cache";

export type CacheStatus = "HIT" | "MISS";

export interface RoomServiceRoomRepo {
  list(
    db: DbExecutor,
    filters?: ListRoomsFilters,
  ): Promise<{ items: Room[]; meta: PaginationMeta }>;
  findById(db: DbExecutor, id: number, options?: RoomLookupOptions): Promise<RoomDetail | null>;
}

export interface RoomServiceOptions {
  rooms?: Partial<RoomServiceRoomRepo>;
  redis?: Redis;
  logger?: Logger;
  cachePrefix?: string;
  cache?: RoomCache;
  imageBaseUrl?: string;
}

export interface RoomListResult {
  items: Room[];
  meta: PaginationMeta;
  cacheStatus: CacheStatus;
}

export interface RoomDetailResult {
  room: RoomDetail;
  cacheStatus: CacheStatus;
}

export interface RoomService {
  listRooms(query: RoomsQuery, callerRole?: Role): Promise<RoomListResult>;
  getRoomById(id: number, callerRole?: Role): Promise<RoomDetailResult>;
  invalidateRooms(): Promise<number>;
}

/** Creates the room business-logic service using the provided database executor, repository, and cache. */
export function createRoomService(db: DbExecutor, options: RoomServiceOptions = {}): RoomService {
  const rooms: RoomServiceRoomRepo = options.rooms ? { ...roomModel, ...options.rooms } : roomModel;
  const cache =
    options.cache ??
    createRoomCache({
      redis: options.redis,
      logger: options.logger,
      prefix: options.cachePrefix,
    });
  const imageBaseUrl = options.imageBaseUrl;

  return {
    async listRooms(query: RoomsQuery, callerRole?: Role): Promise<RoomListResult> {
      const isAdmin = callerRole === "admin";
      const includeInactive = isAdmin && query.includeInactive === true;
      const isActive = includeInactive ? query.isActive : undefined;

      if (!isAdmin) {
        const cacheKey = cache.buildListKey({
          type: query.type,
          minPrice: query.minPrice,
          maxPrice: query.maxPrice,
          guests: query.guests,
          checkIn: query.checkIn,
          checkOut: query.checkOut,
          sort: query.sort,
          q: query.q,
          page: query.page,
          limit: query.limit,
        });

        const cached = await cache.get<{ items: Room[]; meta: PaginationMeta }>(cacheKey);
        if (cached !== null) {
          return {
            items: cached.items,
            meta: cached.meta,
            cacheStatus: "HIT",
          };
        }

        // checkIn/checkOut are validated at the route boundary; date availability filtering arrives in step 5.10.
        const fresh = await rooms.list(db, {
          type: query.type,
          minPrice: query.minPrice,
          maxPrice: query.maxPrice,
          guests: query.guests,
          sort: query.sort,
          q: query.q,
          includeInactive: false,
          isActive: undefined,
          page: query.page,
          limit: query.limit,
          imageBaseUrl,
        });

        await cache.set(cacheKey, fresh, ROOM_LIST_TTL_SECONDS);
        return {
          ...fresh,
          cacheStatus: "MISS",
        };
      }

      const fresh = await rooms.list(db, {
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

      return {
        ...fresh,
        cacheStatus: "MISS",
      };
    },

    async getRoomById(id: number, callerRole?: Role): Promise<RoomDetailResult> {
      const isAdmin = callerRole === "admin";

      if (!isAdmin) {
        const cacheKey = cache.buildDetailKey(id);
        const cached = await cache.get<RoomDetail>(cacheKey);
        if (cached !== null) {
          return {
            room: cached,
            cacheStatus: "HIT",
          };
        }

        const room = await rooms.findById(db, id, {
          includeInactive: false,
          imageBaseUrl,
        });

        if (!room) {
          throw new NotFoundError("Room not found");
        }

        await cache.set(cacheKey, room, ROOM_DETAIL_TTL_SECONDS);
        return {
          room,
          cacheStatus: "MISS",
        };
      }

      const room = await rooms.findById(db, id, {
        includeInactive: true,
        imageBaseUrl,
      });

      if (!room) {
        throw new NotFoundError("Room not found");
      }

      return {
        room,
        cacheStatus: "MISS",
      };
    },

    invalidateRooms(): Promise<number> {
      return cache.invalidateRooms();
    },
  };
}
