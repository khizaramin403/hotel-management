import type { Conversation, CursorMeta, Message, PaginationMeta, Role } from "@hotel/shared";
import type { DbExecutor } from "./types";

// ---------------------------------------------------------------------------
// Row types returned by postgres queries (snake_case)
// ---------------------------------------------------------------------------
interface ConversationRow {
  id: number;
  guest_id: number;
  guest_name: string;
  staff_id: number | null;
  status: "open" | "closed";
  last_message_at: Date | null;
  created_at: Date;
  last_message_text: string | null;
  last_message_created_at: Date | null;
  unread_count: string; // bigint comes back as string from pg
}

interface MessageRow {
  id: number;
  conversation_id: number;
  sender_id: number;
  sender_role: "guest" | "staff" | "admin";
  text: string;
  created_at: Date;
}

// ---------------------------------------------------------------------------
// Mapping helpers
// ---------------------------------------------------------------------------
function rowToConversation(row: ConversationRow): Conversation {
  const lastMessage =
    row.last_message_text !== null && row.last_message_created_at !== null
      ? {
          text: row.last_message_text,
          createdAt: row.last_message_created_at.toISOString(),
        }
      : null;

  return {
    id: row.id,
    guestId: row.guest_id,
    guestName: row.guest_name,
    staffId: row.staff_id,
    status: row.status,
    lastMessage,
    unreadCount: parseInt(row.unread_count, 10),
  };
}

function rowToMessage(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    senderRole: row.sender_role,
    text: row.text,
    createdAt: row.created_at.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Filter types
// ---------------------------------------------------------------------------
export interface ListConversationsFilters {
  guestId?: number; // set for guest role (own only)
  status?: "open" | "closed"; // staff/admin: filter by status (defaults to open)
  page: number;
  limit: number;
}

export interface ListMessagesFilters {
  conversationId: number;
  cursor?: number; // id < cursor (newest first)
  limit: number;
}

export interface CreateMessageInput {
  conversationId: number;
  senderId: number;
  senderRole: Role;
  text: string;
}

// ---------------------------------------------------------------------------
// Conversation model
// ---------------------------------------------------------------------------
export const conversationModel = {
  /**
   * Finds the existing open conversation for a guest.
   * Returns null if none.
   */
  async findOpenByGuest(db: DbExecutor, guestId: number): Promise<Conversation | null> {
    const result = await db.query<ConversationRow>(
      `SELECT
         c.id,
         c.guest_id,
         c.guest_name,
         c.staff_id,
         c.status,
         c.last_message_at,
         c.created_at,
         m.text           AS last_message_text,
         m.created_at     AS last_message_created_at,
         COALESCE(
           (SELECT COUNT(*) FROM chat.messages msg
            WHERE msg.conversation_id = c.id
              AND msg.id > COALESCE(
                (SELECT cr.last_read_message_id FROM chat.conversation_reads cr
                 WHERE cr.conversation_id = c.id AND cr.user_id = $2),
                0
              )
           ),
           0
         ) AS unread_count
       FROM chat.conversations c
       LEFT JOIN chat.messages m ON m.id = (
         SELECT id FROM chat.messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1
       )
       WHERE c.guest_id = $1 AND c.status = 'open'
       LIMIT 1`,
      [guestId, guestId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return rowToConversation(row);
  },

  /**
   * Creates a new open conversation for a guest.
   */
  async create(
    db: DbExecutor,
    guestId: number,
    guestName: string,
  ): Promise<Conversation> {
    const result = await db.query<ConversationRow>(
      `INSERT INTO chat.conversations (guest_id, guest_name, status)
       VALUES ($1, $2, 'open')
       RETURNING
         id, guest_id, guest_name, staff_id, status,
         last_message_at, created_at,
         NULL AS last_message_text,
         NULL AS last_message_created_at,
         0::bigint AS unread_count`,
      [guestId, guestName],
    );
    // The row returned by INSERT has bigint 0 as string
    const row = result.rows[0];
    if (!row) throw new Error("Insert did not return a row");
    // unread_count comes as number 0 from the cast, but we store as string for safety
    return {
      id: row.id,
      guestId: row.guest_id,
      guestName: row.guest_name,
      staffId: row.staff_id,
      status: row.status,
      lastMessage: null,
      unreadCount: 0,
    };
  },

  /**
   * Lists conversations with lastMessage and unreadCount in one query.
   * - For guests: only their own conversations.
   * - For staff/admin: all open conversations (or all when no guestId filter).
   */
  async list(
    db: DbExecutor,
    userId: number,
    filters: ListConversationsFilters,
  ): Promise<{ items: Conversation[]; meta: PaginationMeta }> {
    const { guestId, status, page, limit } = filters;
    const offset = (page - 1) * limit;

    // Build WHERE conditions (params for count query, no userId needed there)
    const filterParams: unknown[] = [];
    const conditions: string[] = [];
    let filterParamIdx = 1;

    if (guestId !== undefined) {
      conditions.push(`c.guest_id = $${filterParamIdx++}`);
      filterParams.push(guestId);
    }

    if (status !== undefined) {
      conditions.push(`c.status = $${filterParamIdx++}`);
      filterParams.push(status);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    // Count query — no userId needed
    const countResult = await db.query<{ total: string }>(
      `SELECT COUNT(*) AS total FROM chat.conversations c ${whereClause}`,
      filterParams,
    );
    const total = parseInt(countResult.rows[0]?.total ?? "0", 10);
    const totalPages = Math.ceil(total / limit);

    // Main query: userId is $1 for the unread_count subquery; filter params shift by 1
    const mainParams: unknown[] = [userId];
    const shiftedConditions: string[] = [];
    let mainParamIdx = 2;

    if (guestId !== undefined) {
      shiftedConditions.push(`c.guest_id = $${mainParamIdx++}`);
      mainParams.push(guestId);
    }

    if (status !== undefined) {
      shiftedConditions.push(`c.status = $${mainParamIdx++}`);
      mainParams.push(status);
    }

    const mainWhereClause =
      shiftedConditions.length > 0 ? `WHERE ${shiftedConditions.join(" AND ")}` : "";

    const limitParamIdx = mainParamIdx++;
    const offsetParamIdx = mainParamIdx++;
    mainParams.push(limit, offset);

    const result = await db.query<ConversationRow>(
      `SELECT
         c.id,
         c.guest_id,
         c.guest_name,
         c.staff_id,
         c.status,
         c.last_message_at,
         c.created_at,
         m.text           AS last_message_text,
         m.created_at     AS last_message_created_at,
         COALESCE(
           (SELECT COUNT(*) FROM chat.messages msg
            WHERE msg.conversation_id = c.id
              AND msg.id > COALESCE(
                (SELECT cr.last_read_message_id FROM chat.conversation_reads cr
                 WHERE cr.conversation_id = c.id AND cr.user_id = $1),
                0
              )
           ),
           0
         ) AS unread_count
       FROM chat.conversations c
       LEFT JOIN chat.messages m ON m.id = (
         SELECT id FROM chat.messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1
       )
       ${mainWhereClause}
       ORDER BY c.last_message_at DESC NULLS LAST, c.created_at DESC
       LIMIT $${limitParamIdx} OFFSET $${offsetParamIdx}`,
      mainParams,
    );

    return {
      items: result.rows.map(rowToConversation),
      meta: { page, limit, total, totalPages },
    };
  },

  /**
   * Finds a conversation by id.
   */
  async findById(db: DbExecutor, id: number): Promise<Conversation | null> {
    const result = await db.query<ConversationRow>(
      `SELECT
         c.id,
         c.guest_id,
         c.guest_name,
         c.staff_id,
         c.status,
         c.last_message_at,
         c.created_at,
         m.text           AS last_message_text,
         m.created_at     AS last_message_created_at,
         0::bigint        AS unread_count
       FROM chat.conversations c
       LEFT JOIN chat.messages m ON m.id = (
         SELECT id FROM chat.messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1
       )
       WHERE c.id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return rowToConversation(row);
  },

  /**
   * Updates `last_message_at` (and assigns `staff_id` if unset when staff/admin replies).
   */
  async touchLastMessage(
    db: DbExecutor,
    conversationId: number,
    lastMessageAt: string,
    staffId?: number,
  ): Promise<void> {
    if (staffId !== undefined) {
      await db.query(
        `UPDATE chat.conversations
         SET last_message_at = $2,
             staff_id = COALESCE(staff_id, $3)
         WHERE id = $1`,
        [conversationId, lastMessageAt, staffId],
      );
      return;
    }

    await db.query(
      `UPDATE chat.conversations
       SET last_message_at = $2
       WHERE id = $1`,
      [conversationId, lastMessageAt],
    );
  },

  /**
   * Returns a conversation summary for the staff room with `lastMessage` and staff-side `unreadCount`.
   */
  async findForStaffSummary(db: DbExecutor, id: number): Promise<Conversation | null> {
    const result = await db.query<ConversationRow>(
      `SELECT
         c.id,
         c.guest_id,
         c.guest_name,
         c.staff_id,
         c.status,
         c.last_message_at,
         c.created_at,
         m.text           AS last_message_text,
         m.created_at     AS last_message_created_at,
         COALESCE(
           (SELECT COUNT(*) FROM chat.messages msg
            WHERE msg.conversation_id = c.id
              AND msg.sender_role = 'guest'
              AND msg.id > COALESCE(
                (SELECT MAX(cr.last_read_message_id) FROM chat.conversation_reads cr
                 WHERE cr.conversation_id = c.id AND cr.user_id <> c.guest_id),
                0
              )
           ),
           0
         ) AS unread_count
       FROM chat.conversations c
       LEFT JOIN chat.messages m ON m.id = (
         SELECT id FROM chat.messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1
       )
       WHERE c.id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return rowToConversation(row);
  },
};

// ---------------------------------------------------------------------------
// Message model
// ---------------------------------------------------------------------------
export const messageModel = {
  /**
   * Inserts a new message into a conversation and returns the created Message.
   */
  async create(db: DbExecutor, input: CreateMessageInput): Promise<Message> {
    const result = await db.query<MessageRow>(
      `INSERT INTO chat.messages (conversation_id, sender_id, sender_role, text)
       VALUES ($1, $2, $3, $4)
       RETURNING id, conversation_id, sender_id, sender_role, text, created_at`,
      [input.conversationId, input.senderId, input.senderRole, input.text],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error("Insert message did not return a row");
    }
    return rowToMessage(row);
  },

  /**
   * Returns messages for a conversation using cursor-based pagination (newest first).
   * Returns up to `limit` messages where id < cursor (if cursor provided).
   */
  async list(
    db: DbExecutor,
    filters: ListMessagesFilters,
  ): Promise<{ items: Message[]; meta: CursorMeta }> {
    const { conversationId, cursor, limit } = filters;

    const params: unknown[] = [conversationId, limit];
    let cursorClause = "";
    if (cursor !== undefined) {
      params.push(cursor);
      cursorClause = `AND m.id < $${params.length}`;
    }

    const result = await db.query<MessageRow>(
      `SELECT
         m.id,
         m.conversation_id,
         m.sender_id,
         m.sender_role,
         m.text,
         m.created_at
       FROM chat.messages m
       WHERE m.conversation_id = $1
         ${cursorClause}
       ORDER BY m.id DESC
       LIMIT $2`,
      params,
    );

    const rows = result.rows;
    // nextCursor: the id of the last (oldest) message returned, so the client can pass it next time.
    // If fewer rows than limit returned, no more pages.
    const nextCursor =
      rows.length === limit && rows.length > 0
        ? (rows[rows.length - 1]?.id ?? null)
        : null;

    return {
      items: rows.map(rowToMessage),
      meta: { nextCursor },
    };
  },
};

// ---------------------------------------------------------------------------
// Conversation reads model
// ---------------------------------------------------------------------------
export const conversationReadModel = {
  /**
   * Upserts the read marker for a user in a conversation.
   * When `messageId` is omitted, uses the latest message ID in the conversation.
   */
  async upsert(
    db: DbExecutor,
    conversationId: number,
    userId: number,
    messageId?: number,
  ): Promise<void> {
    if (messageId !== undefined) {
      await db.query(
        `INSERT INTO chat.conversation_reads (conversation_id, user_id, last_read_message_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (conversation_id, user_id)
         DO UPDATE SET last_read_message_id = GREATEST(
           COALESCE(chat.conversation_reads.last_read_message_id, 0),
           EXCLUDED.last_read_message_id
         )`,
        [conversationId, userId, messageId],
      );
      return;
    }

    await db.query(
      `INSERT INTO chat.conversation_reads (conversation_id, user_id, last_read_message_id)
       VALUES (
         $1,
         $2,
         (SELECT MAX(id) FROM chat.messages WHERE conversation_id = $1)
       )
       ON CONFLICT (conversation_id, user_id)
       DO UPDATE SET last_read_message_id = NULLIF(
         GREATEST(
           COALESCE(chat.conversation_reads.last_read_message_id, 0),
           COALESCE(EXCLUDED.last_read_message_id, 0)
         ),
         0
       )`,
      [conversationId, userId],
    );
  },
};
