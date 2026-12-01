import { authorize, createAuthenticate, validate } from "@hotel/service-kit";
import {
  conversationsQuerySchema,
  createConversationSchema,
  idParamSchema,
  messagesQuerySchema,
} from "@hotel/shared";
import { Router } from "express";
import { createChatController, type ChatController } from "../controllers/chatController";
import type { DbExecutor } from "../models/types";
import { createConversationService } from "../services/conversationService";
import type { IceServersConfig } from "../services/iceServers";

export interface ChatRouterOptions {
  accessSecret?: string;
  controller?: ChatController;
  iceServersConfig?: IceServersConfig;
}

/** Builds the `/api/v1/chat` router. */
export function createChatRouter(db: DbExecutor, options: ChatRouterOptions = {}): Router {
  const router = Router();
  const authenticate = createAuthenticate({ secret: options.accessSecret });
  const chatController =
    options.controller ??
    createChatController(createConversationService(db), options.iceServersConfig);

  // POST /chat/conversations — guest only; returns existing open one (200) or creates new (201)
  router.post(
    "/conversations",
    authenticate,
    authorize("guest"),
    validate(createConversationSchema, "body"),
    chatController.createConversation,
  );

  // GET /chat/conversations — guest sees own; staff/admin see all open
  router.get(
    "/conversations",
    authenticate,
    authorize("guest", "staff", "admin"),
    validate(conversationsQuerySchema, "query"),
    chatController.listConversations,
  );

  // GET /chat/conversations/:id/messages — cursor pagination, newest first
  router.get(
    "/conversations/:id/messages",
    authenticate,
    authorize("guest", "staff", "admin"),
    validate(idParamSchema, "params"),
    validate(messagesQuerySchema, "query"),
    chatController.listMessages,
  );

  // GET /chat/ice-servers — STUN + time-limited HMAC TURN credentials for logged-in users
  router.get(
    "/ice-servers",
    authenticate,
    authorize("guest", "staff", "admin"),
    chatController.getIceServers,
  );

  return router;
}
