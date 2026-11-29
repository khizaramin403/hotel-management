import { MAX_PAGE_LIMIT, type PaginationMeta, type Role, type User } from "@hotel/shared";
import type { DbExecutor } from "./types";

export interface UserWithPassword {
  id: number;
  name: string;
  email: string;
  passwordHash: string;
  role: Role;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUserInput {
  name: string;
  email: string;
  passwordHash: string;
  role?: Role;
}

interface UserDbRow {
  id: number;
  name: string;
  email: string;
  role: Role;
  created_at: Date;
}

interface UserWithPasswordDbRow extends UserDbRow {
  password_hash: string;
  updated_at: Date;
}

function mapUserRow(row: UserDbRow): User {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    createdAt: row.created_at.toISOString(),
  };
}

function mapUserWithPasswordRow(row: UserWithPasswordDbRow): UserWithPassword {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    passwordHash: row.password_hash,
    role: row.role,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Finds a user by email case-insensitively, including `passwordHash` for credential verification. */
export async function findByEmail(db: DbExecutor, email: string): Promise<UserWithPassword | null> {
  const result = await db.query<UserWithPasswordDbRow>(
    `SELECT id, name, email, password_hash, role, created_at, updated_at
     FROM auth.users
     WHERE lower(email) = lower($1)
     LIMIT 1`,
    [email.trim()],
  );
  const row = result.rows[0];
  return row ? mapUserWithPasswordRow(row) : null;
}

/** Finds a public user profile by numeric ID (never returning `passwordHash`). */
export async function findById(db: DbExecutor, id: number): Promise<User | null> {
  const result = await db.query<UserDbRow>(
    `SELECT id, name, email, role, created_at
     FROM auth.users
     WHERE id = $1
     LIMIT 1`,
    [id],
  );
  const row = result.rows[0];
  return row ? mapUserRow(row) : null;
}

/** Inserts a new user with a lowercased email and returns the public `User` record. */
export async function create(db: DbExecutor, input: CreateUserInput): Promise<User> {
  const role: Role = input.role ?? "guest";
  const result = await db.query<UserDbRow>(
    `INSERT INTO auth.users (name, email, password_hash, role)
     VALUES ($1, lower($2), $3, $4)
     RETURNING id, name, email, role, created_at`,
    [input.name.trim(), input.email.trim(), input.passwordHash, role],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert user record");
  }
  return mapUserRow(row);
}

/** Returns paginated users filtered by role along with contract `PaginationMeta`. */
export async function listByRole(
  db: DbExecutor,
  role: Role,
  page: number,
  limit: number,
): Promise<{ items: User[]; meta: PaginationMeta }> {
  const safePage = Math.max(1, Math.trunc(page));
  const safeLimit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.trunc(limit)));
  const offset = (safePage - 1) * safeLimit;

  const countResult = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM auth.users
     WHERE role = $1`,
    [role],
  );
  const total = countResult.rows[0]?.total ?? 0;

  const listResult = await db.query<UserDbRow>(
    `SELECT id, name, email, role, created_at
     FROM auth.users
     WHERE role = $1
     ORDER BY id DESC
     LIMIT $2 OFFSET $3`,
    [role, safeLimit, offset],
  );

  return {
    items: listResult.rows.map(mapUserRow),
    meta: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit),
    },
  };
}

/** Deletes a user by ID, returning `true` if a row was removed. */
export async function deleteUser(db: DbExecutor, id: number): Promise<boolean> {
  const result = await db.query<{ id: number }>(
    `DELETE FROM auth.users
     WHERE id = $1
     RETURNING id`,
    [id],
  );
  return (result.rowCount ?? 0) > 0;
}

export const userModel = {
  findByEmail,
  findById,
  create,
  listByRole,
  delete: deleteUser,
};
