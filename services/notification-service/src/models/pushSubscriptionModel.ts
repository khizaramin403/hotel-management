import type { DbExecutor } from "./types";

interface PushSubscriptionRow {
  id: number;
  user_id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: Date;
}

export interface PushSubscriptionRecord {
  id: number;
  userId: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
}

export interface UpsertPushSubscriptionInput {
  userId: number;
  endpoint: string;
  p256dh: string;
  auth: string;
}

function rowToRecord(row: PushSubscriptionRow): PushSubscriptionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    createdAt: row.created_at.toISOString(),
  };
}

export const pushSubscriptionModel = {
  /** Inserts or updates a browser push subscription keyed by unique `endpoint`. */
  async upsert(
    db: DbExecutor,
    input: UpsertPushSubscriptionInput,
  ): Promise<PushSubscriptionRecord> {
    const result = await db.query<PushSubscriptionRow>(
      `INSERT INTO notifications.push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint)
       DO UPDATE SET
         user_id = EXCLUDED.user_id,
         p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth
       RETURNING id, user_id, endpoint, p256dh, auth, created_at`,
      [input.userId, input.endpoint, input.p256dh, input.auth],
    );

    const row = result.rows[0];
    if (!row) {
      throw new Error("Push subscription upsert did not return a row");
    }
    return rowToRecord(row);
  },

  /** Lists all push subscriptions belonging to `userId`. */
  async findByUserId(db: DbExecutor, userId: number): Promise<PushSubscriptionRecord[]> {
    const result = await db.query<PushSubscriptionRow>(
      `SELECT id, user_id, endpoint, p256dh, auth, created_at
       FROM notifications.push_subscriptions
       WHERE user_id = $1
       ORDER BY id ASC`,
      [userId],
    );
    return result.rows.map(rowToRecord);
  },

  /** Deletes a subscription owned by `userId` matching `endpoint`. Returns true if removed. */
  async deleteByUserAndEndpoint(
    db: DbExecutor,
    userId: number,
    endpoint: string,
  ): Promise<boolean> {
    const result = await db.query<{ id: number }>(
      `DELETE FROM notifications.push_subscriptions
       WHERE user_id = $1 AND endpoint = $2
       RETURNING id`,
      [userId, endpoint],
    );
    return (result.rowCount ?? result.rows.length) > 0;
  },

  /** Deletes a subscription globally by `endpoint` (used on 404/410 push responses). */
  async deleteByEndpoint(db: DbExecutor, endpoint: string): Promise<boolean> {
    const result = await db.query<{ id: number }>(
      `DELETE FROM notifications.push_subscriptions
       WHERE endpoint = $1
       RETURNING id`,
      [endpoint],
    );
    return (result.rowCount ?? result.rows.length) > 0;
  },
};
