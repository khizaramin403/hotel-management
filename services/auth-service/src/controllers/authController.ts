import { created } from "@hotel/service-kit";
import type { RegisterInput } from "@hotel/shared";
import type { Request, Response } from "express";
import type { AuthService } from "../services/authService";

export interface AuthController {
  register(req: Request, res: Response): Promise<void>;
}

/** Creates Express route handlers delegating auth operations to `AuthService`. */
export function createAuthController(authService: AuthService): AuthController {
  return {
    async register(req: Request, res: Response): Promise<void> {
      const input = req.body as RegisterInput;
      const user = await authService.register(input);
      created(res, { user });
    },
  };
}
