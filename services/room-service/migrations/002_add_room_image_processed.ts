import type { MigrationBuilder } from "node-pg-migrate";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.addColumn(
    { schema: "rooms", name: "room_images" },
    {
      processed: {
        type: "boolean",
        notNull: true,
        default: false,
      },
    },
  );
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropColumn({ schema: "rooms", name: "room_images" }, "processed", { ifExists: true });
}
