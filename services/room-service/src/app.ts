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
import { createRoomController } from "./controllers/roomController";
import type { DbExecutor } from "./models/types";
import { createRoomRouter } from "./routes/index";
import { createInternalRoomRouter } from "./routes/internal";
import type { BookingClient } from "./services/bookingClient";
import type { RoomCache } from "./services/cache";
import {
  createRoomService,
  type ImageResizeQueueLike,
  type RoomServiceImageRepo,
  type RoomServiceRoomRepo,
} from "./services/roomService";
import type { ImageStorage, S3StorageConfig } from "./services/s3Storage";

export interface RoomAppOptions {
  db?: DbExecutor;
  rooms?: Partial<RoomServiceRoomRepo>;
  images?: Partial<RoomServiceImageRepo>;
  cache?: RoomCache;
  redis?: Redis;
  redisUrl?: string;
  cachePrefix?: string;
  trustProxy?: TrustProxySetting;
  allowedOrigins?: string | readonly string[];
  logger?: Logger;
  jwtAccessSecret?: string;
  internalKey?: string;
  bookingServiceUrl?: string;
  bookingClient?: BookingClient;
  imageBaseUrl?: string;
  imageStorage?: ImageStorage;
  imageResizeQueue?: ImageResizeQueueLike;
  s3Config?: Partial<S3StorageConfig>;
  isProduction?: boolean;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

/** Builds the Express 5 application for `room-service`. */
export function createApp(options: RoomAppOptions = {}): express.Express {
  const logger = options.logger ?? createLogger("room-service");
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
  if (options.db) {
    const roomService = createRoomService(options.db, {
      rooms: options.rooms,
      images: options.images,
      cache: options.cache,
      imageBaseUrl: options.imageBaseUrl,
      imageStorage: options.imageStorage,
      imageResizeQueue: options.imageResizeQueue,
      s3Config: options.s3Config,
      bookingClient: options.bookingClient,
      bookingServiceUrl: options.bookingServiceUrl,
      internalKey: options.internalKey,
      redis: options.redis,
      redisUrl: options.redisUrl,
      logger,
      cachePrefix: options.cachePrefix,
    });
    const roomController = createRoomController(roomService, {
      isProduction: options.isProduction,
    });

    app.use(
      "/api/v1/rooms",
      createRoomRouter(options.db, {
        accessSecret: options.jwtAccessSecret,
        controller: roomController,
      }),
    );
    app.use(
      "/internal/rooms",
      createInternalRoomRouter(options.db, {
        internalKey: options.internalKey,
        controller: roomController,
      }),
    );
  }
  app.use(healthRouter("room-service", { db: options.db, redis: options.redis }));
  app.use(notFoundHandler);
  app.use(createErrorHandler({ logger }));

  return app;
}
