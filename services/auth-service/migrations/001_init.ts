import type { MigrationBuilder } from "node-pg-migrate";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createSchema("auth", { ifNotExists: true });

  pgm.createTable(
    { schema: "auth", name: "users" },
    {
      id: { type: "serial", primaryKey: true },
      name: { type: "text", notNull: true },
      email: { type: "text", notNull: true },
      password_hash: { type: "text", notNull: true },
      role: {
        type: "text",
        notNull: true,
        default: "guest",
        check: "role IN ('guest', 'staff', 'admin')",
      },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
      updated_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
  );

  pgm.sql("CREATE UNIQUE INDEX users_email_lower_uq ON auth.users (lower(email));");
  pgm.createIndex({ schema: "auth", name: "users" }, ["role", "id"], {
    name: "users_role_id_idx",
  });

  pgm.createTable(
    { schema: "auth", name: "refresh_tokens" },
    {
      id: { type: "serial", primaryKey: true },
      user_id: {
        type: "integer",
        notNull: true,
        references: { schema: "auth", name: "users" },
        onDelete: "CASCADE",
      },
      token_hash: { type: "text", notNull: true, unique: true },
      expires_at: { type: "timestamptz", notNull: true },
      revoked_at: { type: "timestamptz", notNull: false, default: null },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
  );

  pgm.createIndex({ schema: "auth", name: "refresh_tokens" }, "user_id", {
    name: "refresh_tokens_user_id_idx",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable({ schema: "auth", name: "refresh_tokens" }, { ifExists: true });
  pgm.dropTable({ schema: "auth", name: "users" }, { ifExists: true });
}
