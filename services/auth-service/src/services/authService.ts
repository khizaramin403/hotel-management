import { ConflictError, UnauthenticatedError } from "@hotel/service-kit";
import { ERROR_CODE, type LoginInput, type RegisterInput, type User } from "@hotel/shared";
import argon2 from "argon2";
import {
  refreshTokenModel,
  type CreateRefreshTokenInput,
  type RefreshTokenRecord,
} from "../models/refreshTokenModel";
import type { DbExecutor } from "../models/types";
import { userModel, type CreateUserInput, type UserWithPassword } from "../models/userModel";
import { createTokenService, type TokenService } from "./tokenService";

// Non-secret valid Argon2id hash verified on unknown-email logins to keep response timing uniform.
const DUMMY_PASSWORD_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$zg3z8cMRaY2p/FeYKOgn4w$iTYWaLMJZk6Tufta0JVahPAYJbTwdLJkGiFPuf+x7fo";
const INVALID_CREDENTIALS_MESSAGE = "Email or password is incorrect";

export interface AuthServiceUserRepo {
  findByEmail(db: DbExecutor, email: string): Promise<UserWithPassword | null>;
  create(db: DbExecutor, input: CreateUserInput): Promise<User>;
}

export interface AuthServiceRefreshTokenRepo {
  create(db: DbExecutor, input: CreateRefreshTokenInput): Promise<RefreshTokenRecord>;
}

export interface AuthServiceDeps {
  users?: AuthServiceUserRepo;
  refreshTokens?: AuthServiceRefreshTokenRepo;
  tokenService?: TokenService;
}

export interface LoginResult {
  user: User;
  accessToken: string;
  refreshToken: string;
}

export interface AuthService {
  register(input: RegisterInput): Promise<User>;
  login(input: LoginInput): Promise<LoginResult>;
}

function isUniqueViolationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

function toPublicUser(record: UserWithPassword): User {
  return {
    id: record.id,
    name: record.name,
    email: record.email,
    role: record.role,
    createdAt: record.createdAt,
  };
}

/** Creates the auth business-logic service using the provided database executor and repositories. */
export function createAuthService(
  db: DbExecutor,
  depsOrUsers: AuthServiceDeps | AuthServiceUserRepo = {},
): AuthService {
  const deps: AuthServiceDeps = "findByEmail" in depsOrUsers ? { users: depsOrUsers } : depsOrUsers;
  const users = deps.users ?? userModel;
  const refreshTokens = deps.refreshTokens ?? refreshTokenModel;
  const tokenService = deps.tokenService ?? createTokenService();

  return {
    async register(input: RegisterInput): Promise<User> {
      const normalizedEmail = input.email.trim().toLowerCase();
      const existing = await users.findByEmail(db, normalizedEmail);
      if (existing) {
        throw new ConflictError("Email is already registered", ERROR_CODE.EMAIL_TAKEN);
      }

      const passwordHash = await argon2.hash(input.password);

      try {
        return await users.create(db, {
          name: input.name.trim(),
          email: normalizedEmail,
          passwordHash,
          role: "guest",
        });
      } catch (error: unknown) {
        if (isUniqueViolationError(error)) {
          throw new ConflictError("Email is already registered", ERROR_CODE.EMAIL_TAKEN);
        }
        throw error;
      }
    },

    async login(input: LoginInput): Promise<LoginResult> {
      const normalizedEmail = input.email.trim().toLowerCase();
      const userRecord = await users.findByEmail(db, normalizedEmail);
      const hashToVerify = userRecord ? userRecord.passwordHash : DUMMY_PASSWORD_HASH;

      let passwordMatches = false;
      try {
        passwordMatches = await argon2.verify(hashToVerify, input.password);
      } catch {
        passwordMatches = false;
      }

      if (!userRecord || !passwordMatches) {
        throw new UnauthenticatedError(INVALID_CREDENTIALS_MESSAGE, ERROR_CODE.UNAUTHENTICATED);
      }

      const user = toPublicUser(userRecord);
      const accessToken = tokenService.signAccess(user);
      const refresh = tokenService.signRefresh();

      await refreshTokens.create(db, {
        userId: user.id,
        tokenHash: refresh.tokenHash,
        expiresAt: refresh.expiresAt,
      });

      return {
        user,
        accessToken,
        refreshToken: refresh.token,
      };
    },
  };
}
