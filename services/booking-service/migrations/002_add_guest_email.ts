import type { MigrationBuilder } from "node-pg-migrate";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn(
    { schema: "bookings", name: "bookings" },
    {
      guest_email: { type: "text", notNull: false, default: null },
    },
  );

  pgm.sql(
    "CREATE INDEX bookings_pending_expires_at_idx ON bookings.bookings (expires_at) WHERE status = 'pending' AND expires_at IS NOT NULL;",
  );
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql("DROP INDEX IF EXISTS bookings.bookings_pending_expires_at_idx;");
  pgm.dropColumn({ schema: "bookings", name: "bookings" }, "guest_email", { ifExists: true });
}
