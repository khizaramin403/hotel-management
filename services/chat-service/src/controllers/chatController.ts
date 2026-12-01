import { created, ok, UnauthenticatedError } from "@hotel/service-kit";
import type { MessagesQuery } from "@hotel/shared";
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

      const page = Math.max(1, parseInt(String(req.query["page"] ?? "1"), 10) || 1);
      const limit = Math.min(
        50,
        Math.max(1, parseInt(String(req.query["limit"] ?? "20"), 10) || 20),
      );

      const result = await service.listConversations(req.user, page, limit);
      ok(res, result.items, result.meta);
    },

    async listMessages(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const rawId = req.params["id"];
      const rawIdStr = Array.isArray(rawId) ? (rawId[0] ?? "") : (rawId ?? "");
      const conversationId = parseInt(rawIdStr, 10);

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
