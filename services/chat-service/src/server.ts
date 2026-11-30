import { createLogger, createPool, gracefulShutdown } from "@hotel/service-kit";
import { createApp } from "./app";
import { getEnv, loadRootEnv } from "./config/env";

function start(): void {
  loadRootEnv();
  const env = getEnv();
  const logger = createLogger("chat-service", { level: env.LOG_LEVEL });
  const pool = createPool({
    connectionString: env.DATABASE_URL,
    schema: "chat",
    logger,
  });

  const app = createApp({
    db: pool,
    trustProxy: env.trustProxy,
    allowedOrigins: env.ALLOWED_ORIGINS,
    logger,
    jwtAccessSecret: env.JWT_ACCESS_SECRET,
  });

  const server = app.listen(env.port, () => {
    logger.info({ port: env.port, trustProxy: env.trustProxy }, "chat-service listening");
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    logger.error(
      { port: env.port, code: error.code, error: error.message },
      error.code === "EADDRINUSE"
        ? "chat-service port already in use"
        : "chat-service server error",
    );
    void pool.end().finally(() => process.exit(1));
  });

  gracefulShutdown(server, [() => pool.end()], { logger });
}

start();
