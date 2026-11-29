import type { Logger } from "@hotel/service-kit";
import type Redis from "ioredis";

export const ROOM_CACHE_PREFIX = "rooms:";
export const ROOM_LIST_TTL_SECONDS = 60;
export const ROOM_DATE_LIST_TTL_SECONDS = 15;
export const ROOM_DETAIL_TTL_SECONDS = 120;

const DEFAULT_OP_TIMEOUT_MS = 500;
const SCAN_BATCH_COUNT = 100;
const DEL_CHUNK_SIZE = 500;
const DOWN_REDIS_STATUSES = new Set<string>(["close", "end", "reconnecting"]);

export interface RoomCacheOptions {
  redis?: Redis;
  logger?: Logger;
  prefix?: string;
  opTimeoutMs?: number;
}

export interface InvalidateRoomsOptions {
  prefix?: string;
  logger?: Logger;
  opTimeoutMs?: number;
}

export interface RoomCache {
  readonly prefix: string;
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<boolean>;
  invalidateRooms(): Promise<number>;
  buildListKey(params: Record<string, unknown>): string;
  buildDetailKey(roomId: number): string;
}

function normalizePrefix(rawPrefix: string | undefined): string {
  const trimmed = rawPrefix?.trim();
  if (!trimmed) {
    return ROOM_CACHE_PREFIX;
  }
  return trimmed.endsWith(":") ? trimmed : `${trimmed}:`;
}

function isRedisUnavailable(redis: Redis): boolean {
  const status = (redis as { status?: unknown }).status;
  return typeof status === "string" && DOWN_REDIS_STATUSES.has(status);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (timeoutMs <= 0) {
    return promise;
  }

  // Prevent late rejections from turning into unhandledRejection warnings if timeout wins first.
  promise.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Filters out empty/nullish values, trims strings, and returns keys sorted lexicographically. */
export function sanitizeQueryParams(
  params: Record<string, unknown>,
): Record<string, string | number | boolean> {
  const sanitized: Record<string, string | number | boolean> = {};
  const sortedKeys = Object.keys(params).sort();

  for (const key of sortedKeys) {
    const raw = params[key];
    if (raw === undefined || raw === null) {
      continue;
    }

    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        continue;
      }
      sanitized[key] = trimmed;
      continue;
    }

    if (typeof raw === "number") {
      if (Number.isFinite(raw)) {
        sanitized[key] = raw;
      }
      continue;
    }

    if (typeof raw === "boolean") {
      sanitized[key] = raw;
    }
  }

  return sanitized;
}

/** Builds a deterministic cache key for room list queries from sorted, sanitized params. */
export function buildRoomListCacheKey(
  params: Record<string, unknown>,
  prefix: string = ROOM_CACHE_PREFIX,
): string {
  const sanitized = sanitizeQueryParams(params);
  const queryParts = Object.entries(sanitized).map(
    ([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`,
  );
  const suffix = queryParts.length > 0 ? queryParts.join("&") : "default";
  return `${normalizePrefix(prefix)}list:${suffix}`;
}

/** Builds a deterministic cache key for a single room detail lookup. */
export function buildRoomDetailCacheKey(
  roomId: number,
  prefix: string = ROOM_CACHE_PREFIX,
): string {
  return `${normalizePrefix(prefix)}detail:${roomId}`;
}

/**
 * Deletes all cached room keys matching `<prefix>*` using cursor-based `SCAN` (never `KEYS`).
 * Fails open with a warning log if Redis is unavailable.
 */
export async function invalidateRooms(
  redis: Redis | undefined,
  options: InvalidateRoomsOptions = {},
): Promise<number> {
  if (!redis) {
    return 0;
  }

  const normalizedPrefix = normalizePrefix(options.prefix);
  const pattern = `${normalizedPrefix}*`;
  const logger = options.logger;
  const opTimeoutMs = options.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;

  if (isRedisUnavailable(redis)) {
    logger?.warn(
      { pattern, status: redis.status },
      "redis unavailable; skipping room cache invalidation",
    );
    return 0;
  }

  try {
    let cursor = "0";
    let deletedCount = 0;

    do {
      const [nextCursor, keys] = await withTimeout(
        redis.scan(cursor, "MATCH", pattern, "COUNT", SCAN_BATCH_COUNT),
        opTimeoutMs,
        "Redis SCAN timed out",
      );
      cursor = nextCursor;

      for (let i = 0; i < keys.length; i += DEL_CHUNK_SIZE) {
        const chunk = keys.slice(i, i + DEL_CHUNK_SIZE);
        if (chunk.length > 0) {
          const removed = await withTimeout(
            redis.del(...chunk),
            opTimeoutMs,
            "Redis DEL timed out",
          );
          deletedCount += removed;
        }
      }
    } while (cursor !== "0");

    return deletedCount;
  } catch (err: unknown) {
    logger?.warn({ err, pattern }, "room cache invalidation failed; failing open");
    return 0;
  }
}

/** Creates a fail-open Redis JSON cache helper for public room reads. */
export function createRoomCache(options: RoomCacheOptions = {}): RoomCache {
  const redis = options.redis;
  const logger = options.logger;
  const prefix = normalizePrefix(options.prefix);
  const opTimeoutMs = options.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;

  return {
    prefix,

    buildListKey(params: Record<string, unknown>): string {
      return buildRoomListCacheKey(params, prefix);
    },

    buildDetailKey(roomId: number): string {
      return buildRoomDetailCacheKey(roomId, prefix);
    },

    async get<T>(key: string): Promise<T | null> {
      if (!redis) {
        return null;
      }

      if (isRedisUnavailable(redis)) {
        logger?.warn({ key, status: redis.status }, "redis unavailable; cache get failed open");
        return null;
      }

      try {
        const raw = await withTimeout(redis.get(key), opTimeoutMs, "Redis GET timed out");
        if (raw === null) {
          return null;
        }
        return JSON.parse(raw) as T;
      } catch (err: unknown) {
        logger?.warn({ err, key }, "room cache get failed; falling back to database");
        return null;
      }
    },

    async set(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
      if (!redis) {
        return false;
      }

      if (isRedisUnavailable(redis)) {
        logger?.warn({ key, status: redis.status }, "redis unavailable; cache set skipped");
        return false;
      }

      const safeTtl = Math.max(1, Math.trunc(ttlSeconds));
      try {
        const serialized = JSON.stringify(value);
        await withTimeout(
          redis.set(key, serialized, "EX", safeTtl),
          opTimeoutMs,
          "Redis SET timed out",
        );
        return true;
      } catch (err: unknown) {
        logger?.warn({ err, key }, "room cache set failed; continuing without caching");
        return false;
      }
    },

    invalidateRooms(): Promise<number> {
      return invalidateRooms(redis, { prefix, logger, opTimeoutMs });
    },
  };
}
