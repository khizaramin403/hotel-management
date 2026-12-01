import type { Logger } from "@hotel/service-kit";
import type Redis from "ioredis";

export interface MessageRateLimiter {
  consume(userId: number): Promise<boolean>;
}

export interface RateLimiterConfig {
  max?: number;
  windowMs?: number;
  prefix?: string;
  logger?: Logger;
}

const DEFAULT_MAX_MESSAGES = 30;
const DEFAULT_WINDOW_MS = 60_000;

const CONSUME_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return current
`;

/** Creates an in-memory fixed-window per-user rate limiter for `message:send`. */
export function createMemoryMessageRateLimiter(
  config: Pick<RateLimiterConfig, "max" | "windowMs"> = {},
): MessageRateLimiter {
  const max = config.max ?? DEFAULT_MAX_MESSAGES;
  const windowMs = config.windowMs ?? DEFAULT_WINDOW_MS;
  const buckets = new Map<number, { count: number; resetAt: number }>();

  return {
    async consume(userId: number): Promise<boolean> {
      const now = Date.now();
      const existing = buckets.get(userId);
      if (!existing || existing.resetAt <= now) {
        buckets.set(userId, { count: 1, resetAt: now + windowMs });
        return true;
      }

      if (existing.count >= max) {
        return false;
      }

      existing.count += 1;
      return true;
    },
  };
}

/** Creates a Redis-backed fixed-window per-user rate limiter with fail-open in-memory fallback. */
export function createRedisMessageRateLimiter(
  redis: Redis,
  config: RateLimiterConfig = {},
): MessageRateLimiter {
  const max = config.max ?? DEFAULT_MAX_MESSAGES;
  const windowMs = config.windowMs ?? DEFAULT_WINDOW_MS;
  const prefix = (config.prefix ?? "rl:chat:msg").replace(/:+$/, "");
  const fallback = createMemoryMessageRateLimiter({ max, windowMs });

  return {
    async consume(userId: number): Promise<boolean> {
      try {
        const key = `${prefix}:${userId}`;
        const count = Number(await redis.eval(CONSUME_LUA, 1, key, String(windowMs)));
        return count <= max;
      } catch (err: unknown) {
        config.logger?.warn({ err, userId }, "chat rate limiter Redis error; falling back to memory");
        return fallback.consume(userId);
      }
    },
  };
}
