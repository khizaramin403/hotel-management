import type { MigrationBuilder } from "node-pg-migrate";

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createSchema("chat", { ifNotExists: true });

  // conversations table
  pgm.createTable(
    { schema: "chat", name: "conversations" },
    {
      id: { type: "serial", primaryKey: true },
      guest_id: { type: "integer", notNull: true },
      guest_name: { type: "text", notNull: true },
      staff_id: { type: "integer", notNull: false, default: null },
      status: {
        type: "text",
        notNull: true,
        default: "'open'",
        check: "status IN ('open', 'closed')",
      },
      last_message_at: { type: "timestamptz", notNull: false, default: null },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
  );

  // messages table
  pgm.createTable(
    { schema: "chat", name: "messages" },
    {
      id: { type: "serial", primaryKey: true },
      conversation_id: {
        type: "integer",
        notNull: true,
        references: { schema: "chat", name: "conversations" },
        onDelete: "CASCADE",
      },
      sender_id: { type: "integer", notNull: true },
      sender_role: {
        type: "text",
        notNull: true,
        check: "sender_role IN ('guest', 'staff', 'admin')",
      },
      text: { type: "text", notNull: true },
      created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    },
  );

  // conversation_reads table
  pgm.createTable(
    { schema: "chat", name: "conversation_reads" },
    {
      conversation_id: {
        type: "integer",
        notNull: true,
        references: { schema: "chat", name: "conversations" },
        onDelete: "CASCADE",
      },
      user_id: { type: "integer", notNull: true },
      last_read_message_id: { type: "integer", notNull: false, default: null },
    },
    {
      constraints: {
        primaryKey: ["conversation_id", "user_id"],
      },
    },
  );

  // Index: messages(conversation_id, id DESC) - for cursor pagination newest-first
  pgm.sql(
    "CREATE INDEX chat_messages_conv_id_idx ON chat.messages (conversation_id, id DESC);",
  );

  // Index: conversations(status, last_message_at DESC) - for staff list of open conversations
  pgm.sql(
    "CREATE INDEX chat_conversations_status_last_msg_idx ON chat.conversations (status, last_message_at DESC);",
  );

  // UNIQUE partial index: at most one open conversation per guest
  pgm.sql(
    "CREATE UNIQUE INDEX chat_conversations_guest_open_idx ON chat.conversations (guest_id) WHERE status = 'open';",
  );
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable({ schema: "chat", name: "conversation_reads" }, { ifExists: true });
  pgm.dropTable({ schema: "chat", name: "messages" }, { ifExists: true });
  pgm.dropTable({ schema: "chat", name: "conversations" }, { ifExists: true });
}
