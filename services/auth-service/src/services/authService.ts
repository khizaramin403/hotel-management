import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthenticatedError,
} from "@hotel/service-kit";
import {
  ERROR_CODE,
  type CreateStaffInput,
  type LoginInput,
  type PaginationMeta,
  type RegisterInput,
  type Role,
  type User,
} from "@hotel/shared";
import argon2 from "argon2";
import type { Pool } from "pg";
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
  findById(db: DbExecutor, id: number): Promise<User | null>;
  create(db: DbExecutor, input: CreateUserInput): Promise<User>;
  listByRole(
    db: DbExecutor,
    role: Role,
    page: number,
    limit: number,
  ): Promise<{ items: User[]; meta: PaginationMeta }>;
  delete(db: DbExecutor, id: number): Promise<boolean>;
}

export interface AuthServiceRefreshTokenRepo {
  create(db: DbExecutor, input: CreateRefreshTokenInput): Promise<RefreshTokenRecord>;
  find(db: DbExecutor, tokenHash: string): Promise<RefreshTokenRecord | null>;
  revoke(db: DbExecutor, tokenHashOrId: string | number): Promise<boolean>;
  revokeAllForUser(db: DbExecutor, userId: number): Promise<number>;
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
  refresh(rawRefreshToken: string | undefined): Promise<LoginResult>;
  logout(rawRefreshToken: string | undefined, userId?: number): Promise<void>;
  listStaff(page: number, limit: number): Promise<{ items: User[]; meta: PaginationMeta }>;
  createStaff(input: CreateStaffInput): Promise<User>;
  deleteStaff(id: number): Promise<void>;
}

function isUniqueViolationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

function isPool(db: DbExecutor): db is Pool {
  return "connect" in db && typeof db.connect === "function";
}

async function withTransaction<T>(
  db: DbExecutor,
  fn: (executor: DbExecutor) => Promise<T>,
): Promise<T> {
  if (!isPool(db)) {
    return fn(db);
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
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

function isUserRepoOverride(
  value: AuthServiceDeps | Partial<AuthServiceUserRepo>,
): value is Partial<AuthServiceUserRepo> {
  return (
    "findByEmail" in value ||
    "create" in value ||
    "findById" in value ||
    "listByRole" in value ||
    "delete" in value
  );
}

/** Creates the auth business-logic service using the provided database executor and repositories. */
export function createAuthService(
  db: DbExecutor,
  depsOrUsers: AuthServiceDeps | Partial<AuthServiceUserRepo> = {},
): AuthService {
  const deps: AuthServiceDeps = isUserRepoOverride(depsOrUsers)
    ? { users: { ...userModel, ...depsOrUsers } }
    : depsOrUsers;
  const users: AuthServiceUserRepo = { ...userModel, ...deps.users };
  const refreshTokens = deps.refreshTokens ?? refreshTokenModel;
  const tokenService = deps.tokenService ?? createTokenService();

  async function createUserWithRole(
    input: { name: string; email: string; password: string },
    role: Role,
  ): Promise<User> {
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
        role,
      });
    } catch (error: unknown) {
      if (isUniqueViolationError(error)) {
        throw new ConflictError("Email is already registered", ERROR_CODE.EMAIL_TAKEN);
      }
      throw error;
    }
  }

  return {
    register(input: RegisterInput): Promise<User> {
      return createUserWithRole(input, "guest");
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

    async refresh(rawRefreshToken: string | undefined): Promise<LoginResult> {
      const trimmedToken = rawRefreshToken?.trim();
      if (!trimmedToken) {
        throw new UnauthenticatedError("Authentication required", ERROR_CODE.UNAUTHENTICATED);
      }

      const tokenHash = tokenService.hashRefreshToken(trimmedToken);
      const existing = await refreshTokens.find(db, tokenHash);
      if (!existing) {
        throw new UnauthenticatedError("Invalid refresh token", ERROR_CODE.UNAUTHENTICATED);
      }

      if (existing.revokedAt !== null) {
        await refreshTokens.revokeAllForUser(db, existing.userId);
        throw new UnauthenticatedError(
          "Refresh token has been revoked",
          ERROR_CODE.UNAUTHENTICATED,
        );
      }

      if (existing.expiresAt.getTime() <= Date.now()) {
        throw new UnauthenticatedError("Refresh token expired", ERROR_CODE.UNAUTHENTICATED);
      }

      let concurrentReuse = false;
      const rotated = await withTransaction(db, async (tx) => {
        const revoked = await refreshTokens.revoke(tx, tokenHash);
        if (!revoked) {
          concurrentReuse = true;
          return null;
        }

        const user = await users.findById(tx, existing.userId);
        if (!user) {
          throw new UnauthenticatedError("User not found", ERROR_CODE.UNAUTHENTICATED);
        }

        const accessToken = tokenService.signAccess(user);
        const nextRefresh = tokenService.signRefresh();

        await refreshTokens.create(tx, {
          userId: user.id,
          tokenHash: nextRefresh.tokenHash,
          expiresAt: nextRefresh.expiresAt,
        });

        return {
          user,
          accessToken,
          refreshToken: nextRefresh.token,
        };
      });

      if (concurrentReuse || !rotated) {
        await refreshTokens.revokeAllForUser(db, existing.userId);
        throw new UnauthenticatedError(
          "Refresh token has been revoked",
          ERROR_CODE.UNAUTHENTICATED,
        );
      }

      return rotated;
    },

    async logout(rawRefreshToken: string | undefined, userId?: number): Promise<void> {
      const trimmedToken = rawRefreshToken?.trim();
      if (!trimmedToken) {
        return;
      }

      const tokenHash = tokenService.hashRefreshToken(trimmedToken);
      if (userId !== undefined) {
        const existing = await refreshTokens.find(db, tokenHash);
        if (!existing || existing.userId !== userId) {
          return;
        }
      }
      await refreshTokens.revoke(db, tokenHash);
    },

    listStaff(page: number, limit: number): Promise<{ items: User[]; meta: PaginationMeta }> {
      return users.listByRole(db, "staff", page, limit);
    },

    createStaff(input: CreateStaffInput): Promise<User> {
      return createUserWithRole(input, "staff");
    },

    async deleteStaff(id: number): Promise<void> {
      const target = await users.findById(db, id);
      if (!target) {
        throw new NotFoundError("Staff user not found", ERROR_CODE.NOT_FOUND);
      }

      if (target.role !== "staff") {
        throw new ForbiddenError("Only staff accounts can be deleted");
      }

      const deleted = await withTransaction(db, async (tx) => {
        await refreshTokens.revokeAllForUser(tx, id);
        return users.delete(tx, id);
      });

      if (!deleted) {
        throw new NotFoundError("Staff user not found", ERROR_CODE.NOT_FOUND);
      }
    },
  };
}
