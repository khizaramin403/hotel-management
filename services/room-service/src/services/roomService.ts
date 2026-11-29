import { ConflictError, NotFoundError, ValidationError, type Logger } from "@hotel/service-kit";
import {
  ERROR_CODE,
  type CreateRoomInput,
  type PaginationMeta,
  type Role,
  type Room,
  type RoomDetail,
  type RoomsQuery,
  type UpdateRoomInput,
} from "@hotel/shared";
import type Redis from "ioredis";
import { roomModel, type ListRoomsFilters, type RoomLookupOptions } from "../models/roomModel";
import type { DbExecutor } from "../models/types";
import {
  createRoomCache,
  ROOM_DETAIL_TTL_SECONDS,
  ROOM_LIST_TTL_SECONDS,
  type RoomCache,
} from "./cache";

const MAX_ROOM_CAPACITY = 8;

export type CacheStatus = "HIT" | "MISS";

export interface RoomServiceRoomRepo {
  list(
    db: DbExecutor,
    filters?: ListRoomsFilters,
  ): Promise<{ items: Room[]; meta: PaginationMeta }>;
  findById(db: DbExecutor, id: number, options?: RoomLookupOptions): Promise<RoomDetail | null>;
  findSummaryById(db: DbExecutor, id: number, options?: RoomLookupOptions): Promise<Room | null>;
  findByNumber(
    db: DbExecutor,
    number: string,
    options?: { imageBaseUrl?: string },
  ): Promise<Room | null>;
  create(db: DbExecutor, input: CreateRoomInput): Promise<RoomDetail>;
  update(
    db: DbExecutor,
    id: number,
    input: UpdateRoomInput,
    options?: { imageBaseUrl?: string },
  ): Promise<RoomDetail | null>;
  softDelete(db: DbExecutor, id: number): Promise<boolean>;
  countActive(db: DbExecutor): Promise<number>;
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
  getInternalRoomById(id: number): Promise<Room>;
  countActiveRooms(): Promise<number>;
  createRoom(input: CreateRoomInput): Promise<RoomDetail>;
  updateRoom(id: number, input: UpdateRoomInput): Promise<RoomDetail>;
  deleteRoom(id: number): Promise<void>;
  invalidateRooms(): Promise<number>;
}

function isUniqueViolationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

function assertCapacityWithinBounds(capacity: number | undefined): void {
  if (capacity !== undefined && capacity > MAX_ROOM_CAPACITY) {
    throw new ValidationError(
      [{ field: "capacity", message: `Capacity must be at most ${MAX_ROOM_CAPACITY}` }],
      "Invalid input",
    );
  }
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

    async getInternalRoomById(id: number): Promise<Room> {
      const room = await rooms.findSummaryById(db, id, {
        includeInactive: true,
        imageBaseUrl,
      });

      if (!room) {
        throw new NotFoundError("Room not found");
      }

      return room;
    },

    countActiveRooms(): Promise<number> {
      return rooms.countActive(db);
    },

    async createRoom(input: CreateRoomInput): Promise<RoomDetail> {
      assertCapacityWithinBounds(input.capacity);

      const normalizedNumber = input.number.trim();
      const existing = await rooms.findByNumber(db, normalizedNumber, { imageBaseUrl });
      if (existing) {
        throw new ConflictError(
          "A room with this number already exists",
          ERROR_CODE.ROOM_NUMBER_TAKEN,
        );
      }

      let created: RoomDetail;
      try {
        created = await rooms.create(db, {
          ...input,
          number: normalizedNumber,
        });
      } catch (error: unknown) {
        if (isUniqueViolationError(error)) {
          throw new ConflictError(
            "A room with this number already exists",
            ERROR_CODE.ROOM_NUMBER_TAKEN,
          );
        }
        throw error;
      }

      await cache.invalidateRooms();
      return created;
    },

    async updateRoom(id: number, input: UpdateRoomInput): Promise<RoomDetail> {
      assertCapacityWithinBounds(input.capacity);

      const existing = await rooms.findById(db, id, {
        includeInactive: true,
        imageBaseUrl,
      });
      if (!existing) {
        throw new NotFoundError("Room not found");
      }

      if (input.number !== undefined) {
        const normalizedNumber = input.number.trim();
        const duplicate = await rooms.findByNumber(db, normalizedNumber, { imageBaseUrl });
        if (duplicate && duplicate.id !== id) {
          throw new ConflictError(
            "A room with this number already exists",
            ERROR_CODE.ROOM_NUMBER_TAKEN,
          );
        }
      }

      let updated: RoomDetail | null;
      try {
        updated = await rooms.update(db, id, input, { imageBaseUrl });
      } catch (error: unknown) {
        if (isUniqueViolationError(error)) {
          throw new ConflictError(
            "A room with this number already exists",
            ERROR_CODE.ROOM_NUMBER_TAKEN,
          );
        }
        throw error;
      }

      if (!updated) {
        throw new NotFoundError("Room not found");
      }

      await cache.invalidateRooms();
      return updated;
    },

    async deleteRoom(id: number): Promise<void> {
      const deleted = await rooms.softDelete(db, id);
      if (!deleted) {
        throw new NotFoundError("Room not found");
      }

      await cache.invalidateRooms();
    },

    invalidateRooms(): Promise<number> {
      return cache.invalidateRooms();
    },
  };
}
