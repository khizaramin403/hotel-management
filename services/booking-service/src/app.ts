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
import { createBookingController } from "./controllers/bookingController";
import type { DbExecutor } from "./models/types";
import { createBookingRouter } from "./routes/index";
import { createInternalBookingRouter } from "./routes/internal";
import {
  createBookingHooks,
  type BookingLifecycleHooks,
} from "./services/bookingHooks";
import { createBookingService } from "./services/bookingService";
import type { RoomClient } from "./services/roomClient";

export interface BookingAppOptions {
  db?: DbExecutor;
  redis?: Redis;
  trustProxy?: TrustProxySetting;
  allowedOrigins?: string | readonly string[];
  logger?: Logger;
  jwtAccessSecret?: string;
  internalKey?: string;
  paymentWebhookSecret?: string;
  roomServiceUrl?: string;
  roomClient?: RoomClient;
  hooks?: Partial<BookingLifecycleHooks>;
  isProduction?: boolean;
  enableDevPayment?: boolean;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

/** Builds the Express 5 application for `booking-service`. */
export function createApp(options: BookingAppOptions = {}): express.Express {
  const logger = options.logger ?? createLogger("booking-service");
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
  const jsonParser = express.json({ limit: "100kb" });
  app.use((req: Request, res: Response, next: NextFunction) => {
    // Keep raw bytes intact on the webhook route for exact HMAC-SHA256 verification.
    if (req.path === "/api/v1/bookings/webhooks/payment" && req.method.toUpperCase() === "POST") {
      next();
      return;
    }
    jsonParser(req, res, next);
  });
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
  if (options.db) {
    const resolvedHooks: Partial<BookingLifecycleHooks> | undefined =
      options.redis && !options.hooks
        ? createBookingHooks({ connection: options.redis, logger })
        : options.redis && options.hooks
          ? {
              ...createBookingHooks({ connection: options.redis, logger }),
              ...options.hooks,
            }
          : options.hooks;

    const bookingService = createBookingService(options.db, {
      roomClient: options.roomClient,
      roomServiceUrl: options.roomServiceUrl,
      internalKey: options.internalKey,
      paymentWebhookSecret: options.paymentWebhookSecret,
      hooks: resolvedHooks,
      logger,
    });
    const bookingController = createBookingController(bookingService);

    app.use(
      "/api/v1/bookings",
      createBookingRouter(options.db, {
        accessSecret: options.jwtAccessSecret,
        redis: options.redis,
        isProduction: options.isProduction,
        enableDevPayment: options.enableDevPayment,
        controller: bookingController,
      }),
    );
    app.use(
      "/internal",
      createInternalBookingRouter(options.db, {
        internalKey: options.internalKey,
        controller: bookingController,
      }),
    );
  }
  app.use(healthRouter("booking-service", { db: options.db, redis: options.redis }));
  app.use(notFoundHandler);
  app.use(createErrorHandler({ logger }));

  return app;
}
