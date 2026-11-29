import type { MigrationBuilder } from "node-pg-migrate";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createSchema("rooms", { ifNotExists: true });

  pgm.createTable(
    { schema: "rooms", name: "rooms" },
    {
      id: { type: "serial", primaryKey: true },
      number: { type: "text", notNull: true, unique: true },
      type: {
        type: "text",
        notNull: true,
        check: "type IN ('Single', 'Double', 'Deluxe', 'Suite', 'Family')",
      },
      price_per_night: {
        type: "integer",
        notNull: true,
        check: "price_per_night > 0",
      },
      capacity: {
        type: "integer",
        notNull: true,
        check: "capacity >= 1 AND capacity <= 8",
      },
      facilities: {
        type: "text[]",
        notNull: true,
        default: pgm.func("'{}'::text[]"),
      },
      description: { type: "text", notNull: true },
      is_active: { type: "boolean", notNull: true, default: true },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
      updated_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
  );

  pgm.createIndex({ schema: "rooms", name: "rooms" }, ["type", "price_per_night"], {
    name: "rooms_type_price_active_idx",
    where: "is_active = true",
  });
  pgm.createIndex({ schema: "rooms", name: "rooms" }, "is_active", {
    name: "rooms_is_active_idx",
  });

  pgm.createTable(
    { schema: "rooms", name: "room_images" },
    {
      id: { type: "serial", primaryKey: true },
      room_id: {
        type: "integer",
        notNull: true,
        references: { schema: "rooms", name: "rooms" },
        onDelete: "CASCADE",
      },
      s3_key: { type: "text", notNull: true },
      is_cover: { type: "boolean", notNull: true, default: false },
      sort_order: {
        type: "integer",
        notNull: true,
        default: 0,
        check: "sort_order >= 0",
      },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
  );

  pgm.createIndex({ schema: "rooms", name: "room_images" }, "room_id", {
    name: "room_images_room_id_idx",
  });
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable({ schema: "rooms", name: "room_images" }, { ifExists: true });
  pgm.dropTable({ schema: "rooms", name: "rooms" }, { ifExists: true });
}
