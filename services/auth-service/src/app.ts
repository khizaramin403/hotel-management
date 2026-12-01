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
import type { SignOptions } from "jsonwebtoken";
import { parseTrustProxy, shouldEnableDocs, type TrustProxySetting } from "./config/env";
import { createDocsRouter } from "./docs/docsRouter";
import type { DbExecutor } from "./models/types";
import { createAuthRouter } from "./routes/index";
import { createTokenService } from "./services/tokenService";

export interface AuthAppOptions {
  db?: DbExecutor;
  redis?: Redis;
  rateLimitPrefix?: string;
  trustProxy?: TrustProxySetting;
  enableDocs?: boolean;
  allowedOrigins?: string | readonly string[];
  logger?: Logger;
  jwtAccessSecret?: string;
  jwtAccessTtl?: SignOptions["expiresIn"];
  isProduction?: boolean;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

/** Builds the Express 5 application for `auth-service`. */
export function createApp(options: AuthAppOptions = {}): express.Express {
  const logger = options.logger ?? createLogger("auth-service");
  const allowedOrigins = parseAllowedOrigins(
    options.allowedOrigins ??
      process.env.ALLOWED_ORIGINS ??
      "http://localhost:3000,http://localhost:8080",
  );
  const trustProxy =
    options.trustProxy ??
    parseTrustProxy(process.env.TRUST_PROXY, process.env.NODE_ENV ?? "development");
  const isProduction = options.isProduction ?? process.env.NODE_ENV === "production";
  const enableDocs =
    options.enableDocs ??
    shouldEnableDocs(process.env.ENABLE_DOCS, process.env.NODE_ENV ?? "development");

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
    const tokenService = createTokenService({
      accessSecret: options.jwtAccessSecret,
      accessTtl: options.jwtAccessTtl,
      isProduction: options.isProduction,
    });
    app.use(
      "/api/v1/auth",
      createAuthRouter(options.db, {
        tokenService,
        accessSecret: options.jwtAccessSecret,
        redis: options.redis,
        rateLimitPrefix: options.rateLimitPrefix,
      }),
    );
  }
  app.use(healthRouter("auth-service", { db: options.db, redis: options.redis }));
  if (!isProduction) {
    app.get("/api/v1/auth/dev/sentry-test", () => {
      throw new Error("Sentry backend test error (dev only)");
    });
  }
  if (enableDocs) {
    app.use("/docs", createDocsRouter());
  }
  app.use(notFoundHandler);
  app.use(createErrorHandler({ logger }));

  return app;
}
