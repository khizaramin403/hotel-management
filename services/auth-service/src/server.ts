import {
  createLogger,
  createPool,
  createRedis,
  gracefulShutdown,
  initSentry,
} from "@hotel/service-kit";
import type { SignOptions } from "jsonwebtoken";
import { createApp } from "./app";
import { getEnv, loadRootEnv } from "./config/env";

function start(): void {
  loadRootEnv();
  const env = getEnv();
  initSentry({ serviceName: "auth-service", environment: env.NODE_ENV });
  const logger = createLogger("auth-service", { level: env.LOG_LEVEL });
  const pool = createPool({
    connectionString: env.DATABASE_URL,
    schema: "auth",
    logger,
  });
  const redis = createRedis(env.REDIS_URL, { logger });

  const app = createApp({
    db: pool,
    redis,
    trustProxy: env.trustProxy,
    enableDocs: env.enableDocs,
    allowedOrigins: env.ALLOWED_ORIGINS,
    logger,
    jwtAccessSecret: env.JWT_ACCESS_SECRET,
    jwtAccessTtl: env.JWT_ACCESS_TTL as SignOptions["expiresIn"],
    isProduction: env.NODE_ENV === "production",
  });

  const server = app.listen(env.port, () => {
    logger.info({ port: env.port, trustProxy: env.trustProxy }, "auth-service listening");
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    logger.error(
      { port: env.port, code: error.code, error: error.message },
      error.code === "EADDRINUSE"
        ? "auth-service port already in use"
        : "auth-service server error",
    );
    void Promise.allSettled([pool.end(), redis.quit()]).finally(() => process.exit(1));
  });

  gracefulShutdown(
    server,
    [() => pool.end(), () => redis.quit().catch(() => redis.disconnect())],
    { logger },
  );
}

start();
