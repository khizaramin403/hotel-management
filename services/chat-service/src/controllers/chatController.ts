import { created, ok, UnauthenticatedError } from "@hotel/service-kit";
import type { ConversationsQuery, IdParam, MessagesQuery } from "@hotel/shared";
import type { Request, Response } from "express";
import type { ConversationService } from "../services/conversationService";
import { buildIceServers, type IceServersConfig } from "../services/iceServers";

export interface ChatController {
  createConversation(req: Request, res: Response): Promise<void>;
  listConversations(req: Request, res: Response): Promise<void>;
  listMessages(req: Request, res: Response): Promise<void>;
  getIceServers(req: Request, res: Response): Promise<void>;
}

export function createChatController(
  service: ConversationService,
  iceServersConfig: IceServersConfig = {},
): ChatController {
  return {
    async createConversation(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const { conversation, isNew } = await service.getOrCreateConversation(req.user);

      if (isNew) {
        created(res, conversation);
      } else {
        ok(res, conversation);
      }
    },

    async listConversations(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const query = req.query as unknown as ConversationsQuery;
      const page = query.page ?? 1;
      const limit = query.limit ?? 20;

      const result = await service.listConversations(req.user, page, limit);
      ok(res, result.items, result.meta);
    },

    async listMessages(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const { id: conversationId } = req.params as unknown as IdParam;

      const query = req.query as unknown as MessagesQuery;
      const cursor = query.cursor;
      const limit = query.limit ?? 30;

      const result = await service.listMessages(req.user, conversationId, cursor, limit);
      ok(res, result.items, result.meta);
    },

    async getIceServers(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const iceServers = buildIceServers(req.user.id, iceServersConfig);
      ok(res, { iceServers });
    },
  };
}
