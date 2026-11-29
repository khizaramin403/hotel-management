import { ERROR_CODE } from "@hotel/shared";
import type { Request, Response } from "express";
import rateLimit, {
  ipKeyGenerator,
  type RateLimitRequestHandler,
  type ValueDeterminingMiddleware,
} from "express-rate-limit";
import type Redis from "ioredis";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import { createRedis } from "./redis";

export { ipKeyGenerator };

export interface LimiterOptions {
  name: string;
  windowMs: number;
  max: number;
  keyGenerator?: ValueDeterminingMiddleware<string>;
  redis?: Redis;
  prefix?: string;
  skip?: ValueDeterminingMiddleware<boolean>;
  passOnStoreError?: boolean;
}

let sharedDefaultRedis: Redis | null = null;

function getSharedDefaultRedis(): Redis {
  if (!sharedDefaultRedis) {
    sharedDefaultRedis = createRedis();
  }
  return sharedDefaultRedis;
}

/** Closes the fallback Redis client created when `limiter()` is called without an explicit `redis` client. */
export async function closeDefaultLimiterRedis(): Promise<void> {
  if (!sharedDefaultRedis) {
    return;
  }
  const client = sharedDefaultRedis;
  sharedDefaultRedis = null;
  await client.quit();
}

/** Creates an `express-rate-limit` middleware backed by `rate-limit-redis` returning the 429 `RATE_LIMITED` envelope. */
export function limiter(options: LimiterOptions): RateLimitRequestHandler {
  const client = options.redis ?? getSharedDefaultRedis();
  const basePrefix = (options.prefix ?? "rl").replace(/:+$/, "");
  const storePrefix = `${basePrefix}:${options.name}:`;

  const store = new RedisStore({
    prefix: storePrefix,
    sendCommand: (...args: string[]) => {
      const [command, ...rest] = args;
      if (!command) {
        return Promise.reject(new Error("Missing Redis command"));
      }
      return client.call(command, ...rest) as Promise<RedisReply>;
    },
  });

  return rateLimit({
    windowMs: options.windowMs,
    limit: options.max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    passOnStoreError: options.passOnStoreError ?? false,
    store,
    ...(options.keyGenerator ? { keyGenerator: options.keyGenerator } : {}),
    ...(options.skip ? { skip: options.skip } : {}),
    handler: (_req: Request, res: Response) => {
      if (!res.getHeader("Retry-After")) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(options.windowMs / 1000))));
      }
      res.status(429).json({
        success: false,
        error: {
          code: ERROR_CODE.RATE_LIMITED,
          message: "Too many requests, please try again later",
        },
      });
    },
  });
}
