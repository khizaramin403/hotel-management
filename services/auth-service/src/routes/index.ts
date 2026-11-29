import { authorize, createAuthenticate, validate } from "@hotel/service-kit";
import {
  createStaffSchema,
  idParamSchema,
  loginSchema,
  registerSchema,
  staffQuerySchema,
} from "@hotel/shared";
import { Router } from "express";
import { createAuthController } from "../controllers/authController";
import type { DbExecutor } from "../models/types";
import { createAuthService } from "../services/authService";
import { createTokenService, type TokenService } from "../services/tokenService";

export interface AuthRouterOptions {
  tokenService?: TokenService;
  accessSecret?: string;
}

/** Builds the `/api/v1/auth` router wired with validation middleware, controller, and service layers. */
export function createAuthRouter(
  db: DbExecutor,
  options: AuthRouterOptions | TokenService = {},
): Router {
  const resolved: AuthRouterOptions = "signAccess" in options ? { tokenService: options } : options;
  const tokenService = resolved.tokenService ?? createTokenService();
  const authenticateMiddleware = createAuthenticate({ secret: resolved.accessSecret });

  const router = Router();
  const authService = createAuthService(db, { tokenService });
  const authController = createAuthController(authService, tokenService);

  router.post("/register", validate(registerSchema, "body"), authController.register);
  router.post("/login", validate(loginSchema, "body"), authController.login);
  router.post("/refresh", authController.refresh);
  router.post("/logout", authController.logout);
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
