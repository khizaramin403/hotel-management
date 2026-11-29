import { ConflictError } from "@hotel/service-kit";
import { ERROR_CODE, type RegisterInput, type User } from "@hotel/shared";
import argon2 from "argon2";
import type { DbExecutor } from "../models/types";
import { userModel, type CreateUserInput, type UserWithPassword } from "../models/userModel";

export interface AuthServiceUserRepo {
  findByEmail(db: DbExecutor, email: string): Promise<UserWithPassword | null>;
  create(db: DbExecutor, input: CreateUserInput): Promise<User>;
}

export interface AuthService {
  register(input: RegisterInput): Promise<User>;
}

function isUniqueViolationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

/** Creates the auth business-logic service using the provided database executor and user model. */
export function createAuthService(
  db: DbExecutor,
  users: AuthServiceUserRepo = userModel,
): AuthService {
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
  };
}
