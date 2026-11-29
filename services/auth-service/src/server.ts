import { createLogger, gracefulShutdown } from "@hotel/service-kit";
import { createApp } from "./app";
import { getEnv, loadRootEnv } from "./config/env";

function start(): void {
  loadRootEnv();
  const env = getEnv();
  const logger = createLogger("auth-service", { level: env.LOG_LEVEL });
  const app = createApp({
    allowedOrigins: env.ALLOWED_ORIGINS,
    logger,
  });

  const server = app.listen(env.port, () => {
    logger.info({ port: env.port }, "auth-service listening");
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    logger.error(
      { port: env.port, code: error.code, error: error.message },
      error.code === "EADDRINUSE"
        ? "auth-service port already in use"
        : "auth-service server error",
    );
    process.exit(1);
  });

  gracefulShutdown(server, [], { logger });
}

start();
