import http from "node:http";
import { closeAllQueues, createLogger, createPool, gracefulShutdown } from "@hotel/service-kit";
import { createApp } from "./app";
import { getEnv, loadRootEnv } from "./config/env";
import { createChatSocketServer } from "./socket";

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
    iceServersConfig: {
      turnSecret: env.TURN_SECRET,
      stunUrl: env.STUN_URL,
      turnUrl: env.TURN_URL,
      ttlSeconds: env.TURN_TTL_SECONDS,
    },
  });

  const server = http.createServer(app);
  const socketServer = createChatSocketServer(server, {
    db: pool,
    redisUrl: env.REDIS_URL,
    allowedOrigins: env.ALLOWED_ORIGINS,
    jwtAccessSecret: env.JWT_ACCESS_SECRET,
    logger,
  });

  server.listen(env.port, () => {
    logger.info({ port: env.port, trustProxy: env.trustProxy }, "chat-service listening");
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    logger.error(
      { port: env.port, code: error.code, error: error.message },
      error.code === "EADDRINUSE"
        ? "chat-service port already in use"
        : "chat-service server error",
    );
    void Promise.allSettled([socketServer.close(), closeAllQueues(), pool.end()]).finally(() =>
      process.exit(1),
    );
  });

  gracefulShutdown(
    server,
    [() => socketServer.close(), () => closeAllQueues(), () => pool.end()],
    { logger },
  );
}

start();
