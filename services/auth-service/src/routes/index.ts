import { authorize, createAuthenticate, validate } from "@hotel/service-kit";
import {
  createStaffSchema,
  idParamSchema,
  loginSchema,
  registerSchema,
  staffQuerySchema,
} from "@hotel/shared";
import { Router, type RequestHandler } from "express";
import type Redis from "ioredis";
import { createAuthController } from "../controllers/authController";
import { createAuthRateLimiters } from "../middleware/rateLimiters";
import type { DbExecutor } from "../models/types";
import { createAuthService } from "../services/authService";
import { createTokenService, type TokenService } from "../services/tokenService";

export interface AuthRouterOptions {
  tokenService?: TokenService;
  accessSecret?: string;
  redis?: Redis;
  rateLimitPrefix?: string;
}

const passThrough: RequestHandler = (_req, _res, next) => {
  next();
};

/** Builds the `/api/v1/auth` router wired with rate limits, validation, controller, and service layers. */
export function createAuthRouter(
  db: DbExecutor,
  options: AuthRouterOptions | TokenService = {},
): Router {
  const resolved: AuthRouterOptions = "signAccess" in options ? { tokenService: options } : options;
  const tokenService = resolved.tokenService ?? createTokenService();
  const authenticateMiddleware = createAuthenticate({ secret: resolved.accessSecret });
  const limiters = resolved.redis
    ? createAuthRateLimiters({
        redis: resolved.redis,
        prefix: resolved.rateLimitPrefix,
      })
    : null;

  const router = Router();
  const authService = createAuthService(db, { tokenService });
  const authController = createAuthController(authService, tokenService);

  if (limiters) {
    router.use(limiters.generalLimiter);
  }

  router.post(
    "/register",
    limiters ? limiters.registerLimiter : passThrough,
    validate(registerSchema, "body"),
    authController.register,
  );
  router.post(
    "/login",
    limiters ? limiters.loginLimiter : passThrough,
    validate(loginSchema, "body"),
    authController.login,
  );
  router.post("/refresh", limiters ? limiters.refreshLimiter : passThrough, authController.refresh);
  router.post("/logout", authenticateMiddleware, authController.logout);
  router.get("/me", authenticateMiddleware, authController.me);

  router.get(
    "/staff",
    authenticateMiddleware,
    authorize("admin"),
    validate(staffQuerySchema, "query"),
    authController.listStaff,
  );
  router.post(
    "/staff",
    authenticateMiddleware,
    authorize("admin"),
    validate(createStaffSchema, "body"),
    authController.createStaff,
  );
  router.delete(
    "/staff/:id",
    authenticateMiddleware,
    authorize("admin"),
    validate(idParamSchema, "params"),
    authController.deleteStaff,
  );

  return router;
}
