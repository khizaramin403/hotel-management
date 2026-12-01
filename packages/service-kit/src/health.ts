import { Router } from "express";

export type HealthDependencyStatus = "ok" | "down";

export interface HealthDbLike {
  query(text: string): Promise<unknown>;
}

export interface HealthRedisLike {
  ping(): Promise<string>;
}

export interface HealthRouterOptions {
  db?: HealthDbLike;
  redis?: HealthRedisLike;
  timeoutMs?: number;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 1_000;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Health check timed out")), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function checkDatabase(db: HealthDbLike, timeoutMs: number): Promise<HealthDependencyStatus> {
  try {
    await withTimeout(db.query("SELECT 1"), timeoutMs);
    return "ok";
  } catch {
    return "down";
  }
}

async function checkRedis(
  redis: HealthRedisLike,
  timeoutMs: number,
): Promise<HealthDependencyStatus> {
  try {
    const reply = await withTimeout(redis.ping(), timeoutMs);
    return reply === "PONG" ? "ok" : "down";
  } catch {
    return "down";
  }
}

/** Builds a `/health` router reporting service status, uptime, and optional DB/Redis connectivity. */
export function healthRouter(serviceName: string, options: HealthRouterOptions = {}): Router {
  const router = Router();
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

  router.get("/health", async (_req, res) => {
    const checks: Record<string, HealthDependencyStatus> = {};
    const tasks: Array<Promise<void>> = [];

    if (options.db) {
      const db = options.db;
      tasks.push(
        checkDatabase(db, timeoutMs).then((status) => {
          checks.db = status;
        }),
      );
    }

    if (options.redis) {
      const redis = options.redis;
      tasks.push(
        checkRedis(redis, timeoutMs).then((status) => {
          checks.redis = status;
        }),
      );
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }

    const hasChecks = Object.keys(checks).length > 0;
    const isDegraded = Object.values(checks).some((status) => status === "down");

    res.status(isDegraded ? 503 : 200).json({
      status: isDegraded ? "degraded" : "ok",
      service: serviceName,
      uptime: Number(process.uptime().toFixed(2)),
      ...(hasChecks ? { checks } : {}),
    });
  });

  return router;
}
