import { created, ok, UnauthenticatedError } from "@hotel/service-kit";
import type {
  CreateStaffInput,
  IdParam,
  LoginInput,
  RegisterInput,
  StaffQuery,
} from "@hotel/shared";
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
  me(req: Request, res: Response): void;
  refresh(req: Request, res: Response): Promise<void>;
  logout(req: Request, res: Response): Promise<void>;
  listStaff(req: Request, res: Response): Promise<void>;
  createStaff(req: Request, res: Response): Promise<void>;
  deleteStaff(req: Request, res: Response): Promise<void>;
}

function readRefreshCookie(req: Request): string | undefined {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const raw = cookies?.[REFRESH_COOKIE_NAME];
  return typeof raw === "string" ? raw : undefined;
}

/** Creates Express route handlers delegating auth operations to `AuthService`. */
export function createAuthController(
  authService: AuthService,
  tokenService: TokenService = createTokenService(),
): AuthController {
  function setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
    res.cookie(ACCESS_COOKIE_NAME, accessToken, tokenService.getAccessCookieOptions());
    res.cookie(REFRESH_COOKIE_NAME, refreshToken, tokenService.getRefreshCookieOptions());
  }

  return {
    async register(req: Request, res: Response): Promise<void> {
      const input = req.body as RegisterInput;
      const user = await authService.register(input);
      created(res, { user });
    },

    async login(req: Request, res: Response): Promise<void> {
      const input = req.body as LoginInput;
      const result = await authService.login(input);
      setAuthCookies(res, result.accessToken, result.refreshToken);
      ok(res, { user: result.user });
    },

    me(req: Request, res: Response): void {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }
      ok(res, { user: req.user });
    },

    async refresh(req: Request, res: Response): Promise<void> {
      const result = await authService.refresh(readRefreshCookie(req));
      setAuthCookies(res, result.accessToken, result.refreshToken);
      ok(res, { user: result.user });
    },

    async logout(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }
      await authService.logout(readRefreshCookie(req), req.user.id);
      res.clearCookie(ACCESS_COOKIE_NAME, tokenService.getClearAccessCookieOptions());
      res.clearCookie(REFRESH_COOKIE_NAME, tokenService.getClearRefreshCookieOptions());
      res.status(204).send();
    },

    async listStaff(req: Request, res: Response): Promise<void> {
      const { page, limit } = req.query as unknown as StaffQuery;
      const result = await authService.listStaff(page, limit);
      ok(res, result.items, result.meta);
    },

    async createStaff(req: Request, res: Response): Promise<void> {
      const input = req.body as CreateStaffInput;
      const user = await authService.createStaff(input);
      created(res, { user });
    },

    async deleteStaff(req: Request, res: Response): Promise<void> {
      const { id } = req.params as unknown as IdParam;
      await authService.deleteStaff(id);
      res.status(204).send();
    },
  };
}
