import { validate } from "@hotel/service-kit";
import { loginSchema, registerSchema } from "@hotel/shared";
import { Router } from "express";
import { createAuthController } from "../controllers/authController";
import type { DbExecutor } from "../models/types";
import { createAuthService } from "../services/authService";
import { createTokenService, type TokenService } from "../services/tokenService";

/** Builds the `/api/v1/auth` router wired with validation middleware, controller, and service layers. */
export function createAuthRouter(
  db: DbExecutor,
  tokenService: TokenService = createTokenService(),
): Router {
  const router = Router();
  const authService = createAuthService(db, { tokenService });
  const authController = createAuthController(authService, tokenService);

  router.post("/register", validate(registerSchema, "body"), authController.register);
  router.post("/login", validate(loginSchema, "body"), authController.login);

  return router;
}
