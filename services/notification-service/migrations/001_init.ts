import type { MigrationBuilder } from "node-pg-migrate";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createSchema("notifications", { ifNotExists: true });

  pgm.createTable(
    { schema: "notifications", name: "push_subscriptions" },
    {
      id: { type: "serial", primaryKey: true },
      user_id: { type: "integer", notNull: true },
      endpoint: { type: "text", notNull: true, unique: true },
      p256dh: { type: "text", notNull: true },
      auth: { type: "text", notNull: true },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
  );

  pgm.sql(
    "CREATE INDEX notifications_push_subscriptions_user_id_idx ON notifications.push_subscriptions (user_id);",
  );
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable({ schema: "notifications", name: "push_subscriptions" }, { ifExists: true });
}
