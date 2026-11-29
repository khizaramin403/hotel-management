import type { MigrationBuilder } from "node-pg-migrate";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql("CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public;");
  pgm.createSchema("bookings", { ifNotExists: true });

  pgm.createTable(
    { schema: "bookings", name: "bookings" },
    {
      id: { type: "serial", primaryKey: true },
      user_id: { type: "integer", notNull: true },
      guest_name: { type: "text", notNull: true },
      room_id: { type: "integer", notNull: true },
      room_number: { type: "text", notNull: true },
      room_type: {
        type: "text",
        notNull: true,
        check: "room_type IN ('Single', 'Double', 'Deluxe', 'Suite', 'Family')",
      },
      check_in: { type: "date", notNull: true },
      check_out: { type: "date", notNull: true },
      guests: {
        type: "integer",
        notNull: true,
        check: "guests >= 1 AND guests <= 8",
      },
      nights: {
        type: "integer",
        notNull: true,
        check: "nights >= 1 AND nights <= 30",
      },
      subtotal: {
        type: "integer",
        notNull: true,
        check: "subtotal >= 0",
      },
      tax_amount: {
        type: "integer",
        notNull: true,
        check: "tax_amount >= 0",
      },
      total_price: {
        type: "integer",
        notNull: true,
        check: "total_price >= 0",
      },
      status: {
        type: "text",
        notNull: true,
        default: "pending",
        check: "status IN ('pending', 'confirmed', 'checked_in', 'checked_out', 'cancelled')",
      },
      expires_at: { type: "timestamptz", notNull: false, default: null },
      idempotency_key: { type: "uuid", notNull: false, default: null },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
      updated_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
    {
      constraints: {
        check: "check_out > check_in",
        unique: ["user_id", "idempotency_key"],
      },
    },
  );

  pgm.sql(`
    ALTER TABLE bookings.bookings
    ADD CONSTRAINT bookings_no_overlap_excl
    EXCLUDE USING gist (
      room_id WITH =,
      daterange(check_in, check_out) WITH &&
    )
    WHERE (status <> 'cancelled');
  `);

  pgm.createIndex({ schema: "bookings", name: "bookings" }, ["room_id", "check_in", "check_out"], {
    name: "bookings_room_dates_idx",
  });
  pgm.sql(
    "CREATE INDEX bookings_user_created_idx ON bookings.bookings (user_id, created_at DESC);",
  );
  pgm.createIndex({ schema: "bookings", name: "bookings" }, ["status", "check_in"], {
    name: "bookings_status_check_in_idx",
  });

  pgm.createTable(
    { schema: "bookings", name: "payments" },
    {
      id: { type: "serial", primaryKey: true },
      booking_id: {
        type: "integer",
        notNull: true,
        references: { schema: "bookings", name: "bookings" },
        onDelete: "CASCADE",
      },
      amount: {
        type: "integer",
        notNull: true,
        check: "amount >= 0",
      },
      status: {
        type: "text",
        notNull: true,
        default: "pending",
        check: "status IN ('pending', 'paid', 'failed', 'refunded')",
      },
      provider_ref: { type: "text", notNull: false, default: null },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
      updated_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
  );

  pgm.createIndex({ schema: "bookings", name: "payments" }, "booking_id", {
    name: "payments_booking_id_idx",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable({ schema: "bookings", name: "payments" }, { ifExists: true });
  pgm.dropTable({ schema: "bookings", name: "bookings" }, { ifExists: true });
}
