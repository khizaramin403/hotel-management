import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type AuthUser,
} from "@hotel/service-kit";
import {
  ERROR_CODE,
  type Conversation,
  type CursorMeta,
  type Message,
  type PaginationMeta,
  type SendMessageInput,
} from "@hotel/shared";
import type { Pool } from "pg";
import {
  conversationModel,
  conversationReadModel,
  messageModel,
  type ListConversationsFilters,
} from "../models/conversationModel";
import type { DbExecutor } from "../models/types";

export interface SendMessageResult {
  message: Message;
  conversation: Conversation;
}

export interface ConversationService {
  getOrCreateConversation(user: AuthUser): Promise<{ conversation: Conversation; isNew: boolean }>;
  findOpenConversationForGuest(guestId: number): Promise<Conversation | null>;
  verifyConversationAccess(user: AuthUser, conversationId: number): Promise<Conversation>;
  listConversations(
    user: AuthUser,
    page: number,
    limit: number,
  ): Promise<{ items: Conversation[]; meta: PaginationMeta }>;
  listMessages(
    user: AuthUser,
    conversationId: number,
    cursor: number | undefined,
    limit: number,
  ): Promise<{ items: Message[]; meta: CursorMeta }>;
  sendMessage(user: AuthUser, input: SendMessageInput): Promise<SendMessageResult>;
  markConversationRead(user: AuthUser, conversationId: number): Promise<Conversation>;
  recordCallEndedMessage(
    user: AuthUser,
    conversationId: number,
    durationSeconds: number,
  ): Promise<Message>;
}

/** Formats elapsed seconds as zero-padded `mm:ss`. */
export function formatCallDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safeSeconds / 60);
  const secs = safeSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function isUniqueViolationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

function isPool(db: DbExecutor): db is Pool {
  return "connect" in db && typeof db.connect === "function";
}

async function withTransaction<T>(
  db: DbExecutor,
  fn: (executor: DbExecutor) => Promise<T>,
): Promise<T> {
  if (!isPool(db)) {
    return fn(db);
  }

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function createConversationService(db: DbExecutor): ConversationService {
  async function assertAccess(user: AuthUser, conversationId: number): Promise<Conversation> {
    const conversation = await conversationModel.findById(db, conversationId);
    if (!conversation) {
      throw new NotFoundError("Conversation not found");
    }

    // Access check: a guest can only access their own conversation
    if (user.role === "guest" && conversation.guestId !== user.id) {
      throw new ForbiddenError("Access denied");
    }

    return conversation;
  }

  return {
    async getOrCreateConversation(user: AuthUser) {
      const existing = await conversationModel.findOpenByGuest(db, user.id);
      if (existing) {
        return { conversation: existing, isNew: false };
      }
      try {
        const conversation = await conversationModel.create(db, user.id, user.name);
        return { conversation, isNew: true };
      } catch (err: unknown) {
        if (isUniqueViolationError(err)) {
          const raced = await conversationModel.findOpenByGuest(db, user.id);
          if (raced) {
            return { conversation: raced, isNew: false };
          }
        }
        throw err;
      }
    },

    async findOpenConversationForGuest(guestId: number) {
      return conversationModel.findOpenByGuest(db, guestId);
    },

    async verifyConversationAccess(user: AuthUser, conversationId: number) {
      return assertAccess(user, conversationId);
    },

    async listConversations(user: AuthUser, page: number, limit: number) {
      const filters: ListConversationsFilters = { page, limit };

      if (user.role === "guest") {
        // Guests see only their own conversations
        filters.guestId = user.id;
      } else {
        // Staff and admin see all open conversations
        filters.status = "open";
      }

      return conversationModel.list(db, user.id, filters);
    },

    async listMessages(
      user: AuthUser,
      conversationId: number,
      cursor: number | undefined,
      limit: number,
    ) {
      await assertAccess(user, conversationId);
      return messageModel.list(db, { conversationId, cursor, limit });
    },

    async sendMessage(user: AuthUser, input: SendMessageInput): Promise<SendMessageResult> {
      const existing = await assertAccess(user, input.conversationId);
      if (existing.status === "closed") {
        throw new ConflictError("Conversation is closed", ERROR_CODE.INVALID_STATE);
      }

      return withTransaction(db, async (tx) => {
        const message = await messageModel.create(tx, {
          conversationId: input.conversationId,
          senderId: user.id,
          senderRole: user.role,
          text: input.text,
        });

        const staffId =
          user.role === "staff" || user.role === "admin" ? user.id : undefined;
        await conversationModel.touchLastMessage(
          tx,
          input.conversationId,
          message.createdAt,
          staffId,
        );

        await conversationReadModel.upsert(tx, input.conversationId, user.id, message.id);

        const updatedConversation = await conversationModel.findForStaffSummary(
          tx,
          input.conversationId,
        );
        if (!updatedConversation) {
          throw new NotFoundError("Conversation not found");
        }

        return { message, conversation: updatedConversation };
      });
    },

    async markConversationRead(user: AuthUser, conversationId: number): Promise<Conversation> {
      await assertAccess(user, conversationId);
      await conversationReadModel.upsert(db, conversationId, user.id);
      const updated = await conversationModel.findForStaffSummary(db, conversationId);
      if (!updated) {
        throw new NotFoundError("Conversation not found");
      }
      return updated;
    },

    async recordCallEndedMessage(
      user: AuthUser,
      conversationId: number,
      durationSeconds: number,
    ): Promise<Message> {
      await assertAccess(user, conversationId);
      const text = `Call ended ${formatCallDuration(durationSeconds)}`;

      return withTransaction(db, async (tx) => {
        const message = await messageModel.create(tx, {
          conversationId,
          senderId: user.id,
          senderRole: user.role,
          text,
        });

        const staffId =
          user.role === "staff" || user.role === "admin" ? user.id : undefined;
        await conversationModel.touchLastMessage(tx, conversationId, message.createdAt, staffId);
        return message;
      });
    },
  };
}
