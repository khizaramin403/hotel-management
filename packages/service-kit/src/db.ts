import { Pool, type PoolConfig } from "pg";
import type { Logger } from "./logger";

const SCHEMA_NAME_PATTERN = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_POOL_MAX = 10;

export interface CreatePoolOptions extends Omit<
  PoolConfig,
  "connectionString" | "max" | "options"
> {
  connectionString: string;
  schema: string;
  max?: number;
  logger?: Logger;
}

/** Creates a `pg.Pool` capped at 10 connections (by default) and scoped to the service schema via `search_path`. */
export function createPool(options: CreatePoolOptions): Pool;
export function createPool(
  connectionString: string,
  schema: string,
  options?: Omit<CreatePoolOptions, "connectionString" | "schema">,
): Pool;
export function createPool(
  arg1: CreatePoolOptions | string,
  arg2?: string,
  arg3: Omit<CreatePoolOptions, "connectionString" | "schema"> = {},
): Pool {
  const normalized: CreatePoolOptions =
    typeof arg1 === "string"
      ? {
          ...arg3,
          connectionString: arg1,
          schema: arg2 ?? "",
        }
      : arg1;

  const { connectionString, schema, max = DEFAULT_POOL_MAX, logger, ...rest } = normalized;

  if (!SCHEMA_NAME_PATTERN.test(schema)) {
    throw new Error(`Invalid Postgres schema name: "${schema}"`);
  }

  const pool = new Pool({
    ...rest,
    connectionString,
    max,
    options: `-c search_path=${schema},public`,
  });

  pool.on("error", (err) => {
    logger?.error({ err, schema }, "postgres pool error");
  });

  return pool;
}
