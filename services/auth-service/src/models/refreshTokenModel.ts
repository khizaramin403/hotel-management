import type { DbExecutor } from "./types";

export interface RefreshTokenRecord {
  id: number;
  userId: number;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface CreateRefreshTokenInput {
  userId: number;
  tokenHash: string;
  expiresAt: Date;
}

interface RefreshTokenDbRow {
  id: number;
  user_id: number;
  token_hash: string;
  expires_at: Date;
  revoked_at: Date | null;
  created_at: Date;
}

function mapRefreshTokenRow(row: RefreshTokenDbRow): RefreshTokenRecord {
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

/** Persists a hashed refresh token for a user. */
export async function createRefreshToken(
  db: DbExecutor,
  input: CreateRefreshTokenInput,
): Promise<RefreshTokenRecord> {
  const result = await db.query<RefreshTokenDbRow>(
    `INSERT INTO auth.refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3)
     RETURNING id, user_id, token_hash, expires_at, revoked_at, created_at`,
    [input.userId, input.tokenHash, input.expiresAt],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Failed to insert refresh token record");
  }
  return mapRefreshTokenRow(row);
}

/** Finds a refresh token record by its SHA-256 token hash. */
export async function findRefreshToken(
  db: DbExecutor,
  tokenHash: string,
): Promise<RefreshTokenRecord | null> {
  const result = await db.query<RefreshTokenDbRow>(
    `SELECT id, user_id, token_hash, expires_at, revoked_at, created_at
     FROM auth.refresh_tokens
     WHERE token_hash = $1
     LIMIT 1`,
    [tokenHash],
  );
  const row = result.rows[0];
  return row ? mapRefreshTokenRow(row) : null;
}

/** Revokes an active refresh token by token hash, returning `true` if it was not already revoked. */
export async function revokeByTokenHash(db: DbExecutor, tokenHash: string): Promise<boolean> {
  const result = await db.query<{ id: number }>(
    `UPDATE auth.refresh_tokens
     SET revoked_at = NOW()
     WHERE token_hash = $1 AND revoked_at IS NULL
     RETURNING id`,
    [tokenHash],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Revokes an active refresh token by numeric ID, returning `true` if it was not already revoked. */
export async function revokeById(db: DbExecutor, id: number): Promise<boolean> {
  const result = await db.query<{ id: number }>(
    `UPDATE auth.refresh_tokens
     SET revoked_at = NOW()
     WHERE id = $1 AND revoked_at IS NULL
     RETURNING id`,
    [id],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Revokes an active refresh token by token hash or numeric ID. */
export async function revokeRefreshToken(
  db: DbExecutor,
  tokenHashOrId: string | number,
): Promise<boolean> {
  return typeof tokenHashOrId === "number"
    ? revokeById(db, tokenHashOrId)
    : revokeByTokenHash(db, tokenHashOrId);
}

/** Revokes all active refresh tokens belonging to a user and returns the count updated. */
export async function revokeAllForUser(db: DbExecutor, userId: number): Promise<number> {
  const result = await db.query(
    `UPDATE auth.refresh_tokens
     SET revoked_at = NOW()
     WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId],
  );
  return result.rowCount ?? 0;
}

export const refreshTokenModel = {
  create: createRefreshToken,
  find: findRefreshToken,
  findByTokenHash: findRefreshToken,
  revoke: revokeRefreshToken,
  revokeByTokenHash,
  revokeById,
  revokeAllForUser,
};
