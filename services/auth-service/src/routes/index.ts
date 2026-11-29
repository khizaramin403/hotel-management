import { validate } from "@hotel/service-kit";
import { registerSchema } from "@hotel/shared";
import { Router } from "express";
import { createAuthController } from "../controllers/authController";
import type { DbExecutor } from "../models/types";
import { createAuthService } from "../services/authService";

/** Builds the `/api/v1/auth` router wired with validation middleware, controller, and service layers. */
export function createAuthRouter(db: DbExecutor): Router {
  const router = Router();
  const authService = createAuthService(db);
  const authController = createAuthController(authService);

  router.post("/register", validate(registerSchema, "body"), authController.register);

  return router;
}
