import Redis, { type RedisOptions } from "ioredis";
import type { Logger } from "./logger";

export interface CreateRedisOptions extends RedisOptions {
  url?: string;
  logger?: Logger;
}

/** Creates a configured `ioredis` client instance with safe error logging. */
export function createRedis(
  urlOrOptions?: string | CreateRedisOptions,
  extraOptions: Omit<CreateRedisOptions, "url"> = {},
): Redis {
  const options: CreateRedisOptions =
    typeof urlOrOptions === "string"
      ? { ...extraOptions, url: urlOrOptions }
      : { ...(urlOrOptions ?? {}), ...extraOptions };

  const { url, logger, ...redisOptions } = options;
  const resolvedUrl = url ?? process.env.REDIS_URL ?? "redis://localhost:6379";

  const client = new Redis(resolvedUrl, redisOptions);
  client.on("error", (err) => {
    logger?.error({ err }, "redis error");
  });

  return client;
}
