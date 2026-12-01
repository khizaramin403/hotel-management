import {
  createErrorHandler,
  createLogger,
  healthRouter,
  notFoundHandler,
  originCheck,
  parseAllowedOrigins,
  requestId,
  type Logger,
} from "@hotel/service-kit";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type Redis from "ioredis";
import { parseTrustProxy, type TrustProxySetting } from "./config/env";
import type { DbExecutor } from "./models/types";
import { createNotificationRouter } from "./routes/index";
import { createPushService, type PushService, type VapidConfig } from "./services/pushService";

export interface NotificationAppOptions {
  db?: DbExecutor;
  redis?: Redis;
  pushService?: PushService;
  vapidConfig?: VapidConfig;
  jwtAccessSecret?: string;
  trustProxy?: TrustProxySetting;
  allowedOrigins?: string | readonly string[];
  logger?: Logger;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

/** Builds the Express 5 application for `notification-service`. */
export function createApp(options: NotificationAppOptions = {}): express.Express {
  const logger = options.logger ?? createLogger("notification-service");
  const allowedOrigins = parseAllowedOrigins(
    options.allowedOrigins ??
      process.env.ALLOWED_ORIGINS ??
      "http://localhost:3000,http://localhost:8080",
  );
  const trustProxy =
    options.trustProxy ??
    parseTrustProxy(process.env.TRUST_PROXY, process.env.NODE_ENV ?? "development");

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);

  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        callback(null, allowedOrigins.includes(normalizeOrigin(origin)));
      },
      credentials: true,
    }),
  );
  app.use(cookieParser());
  app.use(express.json({ limit: "100kb" }));
  app.use(requestId);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const startNs = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      logger.info(
        {
          requestId: req.requestId,
          method: req.method,
          path: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Number(durationMs.toFixed(2)),
        },
        "request",
      );
    });
    next();
  });

  app.use(originCheck(allowedOrigins));

  const resolvedPushService =
    options.pushService ??
    (options.db
      ? createPushService({
          db: options.db,
          vapidConfig: options.vapidConfig ?? {
            publicKey: process.env.VAPID_PUBLIC_KEY,
            privateKey: process.env.VAPID_PRIVATE_KEY,
            subject: process.env.VAPID_SUBJECT,
          },
          logger,
        })
      : null);

  if (resolvedPushService) {
    app.use(
      "/api/v1/notifications",
      createNotificationRouter(resolvedPushService, {
        accessSecret: options.jwtAccessSecret,
      }),
    );
  }

  app.use(healthRouter("notification-service", { db: options.db, redis: options.redis }));
  app.use(notFoundHandler);
  app.use(createErrorHandler({ logger }));

  return app;
}
