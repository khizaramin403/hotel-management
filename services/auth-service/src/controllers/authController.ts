import { created, ok } from "@hotel/service-kit";
import type { LoginInput, RegisterInput } from "@hotel/shared";
import type { Request, Response } from "express";
import type { AuthService } from "../services/authService";
import {
  ACCESS_COOKIE_NAME,
  createTokenService,
  REFRESH_COOKIE_NAME,
  type TokenService,
} from "../services/tokenService";

export interface AuthController {
  register(req: Request, res: Response): Promise<void>;
  login(req: Request, res: Response): Promise<void>;
}

/** Creates Express route handlers delegating auth operations to `AuthService`. */
export function createAuthController(
  authService: AuthService,
  tokenService: TokenService = createTokenService(),
): AuthController {
  return {
    async register(req: Request, res: Response): Promise<void> {
      const input = req.body as RegisterInput;
      const user = await authService.register(input);
      created(res, { user });
    },

    async login(req: Request, res: Response): Promise<void> {
      const input = req.body as LoginInput;
      const result = await authService.login(input);

      res.cookie(ACCESS_COOKIE_NAME, result.accessToken, tokenService.getAccessCookieOptions());
      res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, tokenService.getRefreshCookieOptions());

      ok(res, { user: result.user });
    },
  };
}
