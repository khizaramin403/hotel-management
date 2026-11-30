import {
  ForbiddenError,
  NotFoundError,
  type AuthUser,
} from "@hotel/service-kit";
import type { Conversation, CursorMeta, Message, PaginationMeta } from "@hotel/shared";
import {
  conversationModel,
  messageModel,
  type ListConversationsFilters,
} from "../models/conversationModel";
import type { DbExecutor } from "../models/types";

export interface ConversationService {
  getOrCreateConversation(user: AuthUser): Promise<{ conversation: Conversation; isNew: boolean }>;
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
}

export function createConversationService(db: DbExecutor): ConversationService {
  return {
    async getOrCreateConversation(user: AuthUser) {
      const existing = await conversationModel.findOpenByGuest(db, user.id);
      if (existing) {
        return { conversation: existing, isNew: false };
      }
      const conversation = await conversationModel.create(db, user.id, user.name);
      return { conversation, isNew: true };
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
      const conversation = await conversationModel.findById(db, conversationId);
      if (!conversation) {
        throw new NotFoundError("Conversation not found");
      }

      // Access check: a guest can only see their own conversation
      if (user.role === "guest" && conversation.guestId !== user.id) {
        throw new ForbiddenError("Access denied");
      }

      return messageModel.list(db, { conversationId, cursor, limit });
    },
  };
}
