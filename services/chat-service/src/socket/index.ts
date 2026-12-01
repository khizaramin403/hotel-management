import type http from "node:http";
import {
  AppError,
  createLogger,
  createRedis,
  getQueue,
  parseAllowedOrigins,
  parseCookies,
  verifyAccessToken,
  type AuthUser,
  type Logger,
} from "@hotel/service-kit";
import {
  ERROR_CODE,
  idSchema,
  JOB_NAME,
  QUEUE_NAME,
  sendMessageSchema,
  type ChatMessageJobPayload,
  type Conversation,
  type ErrorCode,
  type Message,
} from "@hotel/shared";
import { createAdapter } from "@socket.io/redis-adapter";
import type Redis from "ioredis";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import type { DbExecutor } from "../models/types";
import { createConversationService, type ConversationService } from "../services/conversationService";
import {
  createMemoryMessageRateLimiter,
  createRedisMessageRateLimiter,
  type MessageRateLimiter,
} from "./rateLimiter";

const DEFAULT_TYPING_THROTTLE_MS = 2_000;
const DEFAULT_TYPING_STOP_THROTTLE_MS = 500;
const DEFAULT_MESSAGE_RATE_LIMIT_MAX = 30;
const DEFAULT_MESSAGE_RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_SDP_BYTES = 16_384;
const MAX_ICE_CANDIDATE_BYTES = 4_096;

function isWithinSerializedSize(value: unknown, maxBytes: number): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string") {
      return false;
    }
    return Buffer.byteLength(serialized, "utf8") <= maxBytes;
  } catch {
    return false;
  }
}

const conversationIdPayloadSchema = z.object({
  conversationId: idSchema,
});

const callSdpPayloadSchema = z.object({
  conversationId: idSchema,
  sdp: z
    .unknown()
    .refine(
      (value) => isWithinSerializedSize(value, MAX_SDP_BYTES),
      `SDP payload is required and must be <= ${MAX_SDP_BYTES} bytes`,
    ),
});

const callIcePayloadSchema = z.object({
  conversationId: idSchema,
  candidate: z
    .unknown()
    .refine(
      (value) => isWithinSerializedSize(value, MAX_ICE_CANDIDATE_BYTES),
      `ICE candidate payload is required and must be <= ${MAX_ICE_CANDIDATE_BYTES} bytes`,
    ),
});

export interface SocketErrorPayload {
  error: {
    code: ErrorCode;
    message: string;
  };
}

export type MessageSendAckPayload = Message | SocketErrorPayload;
export type SimpleAckPayload = { ok: true } | SocketErrorPayload;

export interface ClientToServerEvents {
  "message:send": (
    payload: unknown,
    ack?: (response: MessageSendAckPayload) => void,
  ) => void;
  "typing:start": (payload: unknown) => void;
  "typing:stop": (payload: unknown) => void;
  "conversation:read": (
    payload: unknown,
    ack?: (response: SimpleAckPayload) => void,
  ) => void;
  "conversation:join": (
    payload: unknown,
    ack?: (response: SimpleAckPayload) => void,
  ) => void;
  "call:offer": (payload: unknown, ack?: (response: SimpleAckPayload) => void) => void;
  "call:answer": (payload: unknown, ack?: (response: SimpleAckPayload) => void) => void;
  "call:ice": (payload: unknown, ack?: (response: SimpleAckPayload) => void) => void;
  "call:reject": (payload: unknown, ack?: (response: SimpleAckPayload) => void) => void;
  "call:end": (payload: unknown, ack?: (response: SimpleAckPayload) => void) => void;
}

export interface ServerToClientEvents {
  "message:new": (message: Message) => void;
  typing: (payload: { conversationId: number; userId: number; isTyping: boolean }) => void;
  "conversation:updated": (conversation: Conversation) => void;
  "call:incoming": (payload: { conversationId: number; fromUserId: number; sdp: unknown }) => void;
  "call:answered": (payload: { conversationId: number; sdp: unknown }) => void;
  "call:ice": (payload: { conversationId: number; candidate: unknown }) => void;
  "call:rejected": (payload: { conversationId: number; reason?: string }) => void;
  "call:ended": (payload: { conversationId: number }) => void;
}

interface ActiveCallState {
  conversationId: number;
  callerSocketId: string;
  callerUserId: number;
  calleeSocketId: string | null;
  calleeUserId: number | null;
  answeredAtMs: number | null;
}

export interface InterServerEvents {
  ping: () => void;
}

export interface SocketData {
  user: AuthUser;
}

export type ChatSocketServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

type ChatSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

export interface ChatNotificationQueueLike {
  add(name: "chat.message", data: ChatMessageJobPayload): Promise<unknown>;
}

export interface ChatSocketServerOptions {
  db: DbExecutor;
  conversationService?: ConversationService;
  notificationQueue?: ChatNotificationQueueLike;
  allowedOrigins?: string | readonly string[];
  jwtAccessSecret?: string;
  logger?: Logger;
  redisUrl?: string;
  pubClient?: Redis;
  subClient?: Redis;
  useRedisAdapter?: boolean;
  rateLimiter?: MessageRateLimiter;
  messageRateLimitMax?: number;
  messageRateLimitWindowMs?: number;
  typingThrottleMs?: number;
}

export interface ChatSocketHandle {
  io: ChatSocketServer;
  close: () => Promise<void>;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

export function conversationRoom(conversationId: number): string {
  return `conversation:${conversationId}`;
}

export function userRoom(userId: number): string {
  return `user:${userId}`;
}

export const STAFF_ROOM = "staff";

function toSocketError(err: unknown): SocketErrorPayload {
  if (err instanceof AppError) {
    return {
      error: {
        code: err.code,
        message: err.message,
      },
    };
  }
  return {
    error: {
      code: ERROR_CODE.INTERNAL_ERROR,
      message: "Internal server error",
    },
  };
}

function createAuthError(code: ErrorCode, message: string): Error & { data: { code: ErrorCode; message: string } } {
  const err = new Error(message) as Error & { data: { code: ErrorCode; message: string } };
  err.data = { code, message };
  return err;
}

/** Attaches a configured Socket.IO server to an HTTP server for `chat-service`. */
export function createChatSocketServer(
  httpServer: http.Server,
  options: ChatSocketServerOptions,
): ChatSocketHandle {
  const logger = options.logger ?? createLogger("chat-service");
  const allowedOrigins = parseAllowedOrigins(
    options.allowedOrigins ??
      process.env.ALLOWED_ORIGINS ??
      "http://localhost:3000,http://localhost:8080",
  );
  const service = options.conversationService ?? createConversationService(options.db);
  const typingThrottleMs = options.typingThrottleMs ?? DEFAULT_TYPING_THROTTLE_MS;
  const rateLimitMax = options.messageRateLimitMax ?? DEFAULT_MESSAGE_RATE_LIMIT_MAX;
  const rateLimitWindowMs = options.messageRateLimitWindowMs ?? DEFAULT_MESSAGE_RATE_LIMIT_WINDOW_MS;
  const useRedisAdapter = options.useRedisAdapter ?? true;

  let ownedPubClient: Redis | null = null;
  let ownedSubClient: Redis | null = null;
  let pubClient: Redis | null = options.pubClient ?? null;
  let subClient: Redis | null = options.subClient ?? null;

  if (useRedisAdapter && (!pubClient || !subClient)) {
    const resolvedUrl = options.redisUrl ?? process.env.REDIS_URL ?? "redis://localhost:6379";
    if (!pubClient) {
      pubClient = createRedis(resolvedUrl, { logger });
      ownedPubClient = pubClient;
    }
    if (!subClient) {
      subClient = pubClient.duplicate();
      subClient.on("error", (err: unknown) => {
        logger.error({ err }, "redis subscriber error");
      });
      ownedSubClient = subClient;
    }
  }

  const rateLimiter: MessageRateLimiter =
    options.rateLimiter ??
    (pubClient
      ? createRedisMessageRateLimiter(pubClient, {
          max: rateLimitMax,
          windowMs: rateLimitWindowMs,
          logger,
        })
      : createMemoryMessageRateLimiter({
          max: rateLimitMax,
          windowMs: rateLimitWindowMs,
        }));

  const io: ChatSocketServer = new Server(httpServer, {
    path: "/socket.io",
    cors: {
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        callback(null, allowedOrigins.includes(normalizeOrigin(origin)));
      },
      credentials: true,
    },
  });

  if (useRedisAdapter && pubClient && subClient) {
    io.adapter(createAdapter(pubClient, subClient));
  }

  const activeCalls = new Map<number, ActiveCallState>();

  let resolvedNotificationQueue: ChatNotificationQueueLike | null =
    options.notificationQueue ?? null;
  const getNotificationQueue = (): ChatNotificationQueueLike | null => {
    if (resolvedNotificationQueue) {
      return resolvedNotificationQueue;
    }
    if (process.env.NODE_ENV === "test") {
      return null;
    }
    resolvedNotificationQueue = getQueue(QUEUE_NAME.NOTIFICATIONS, {
      redisUrl: options.redisUrl,
      logger,
    }) as unknown as ChatNotificationQueueLike;
    return resolvedNotificationQueue;
  };

  const enqueueOfflineChatNotification = async (
    result: Awaited<ReturnType<ConversationService["sendMessage"]>>,
    sender: AuthUser,
  ): Promise<void> => {
    const recipientUserId =
      sender.role === "staff" || sender.role === "admin"
        ? result.conversation.guestId
        : result.conversation.staffId;
    if (!recipientUserId || recipientUserId === sender.id) {
      return;
    }

    try {
      const recipientSockets = await io.in(userRoom(recipientUserId)).fetchSockets();
      if (recipientSockets.length > 0) {
        return;
      }

      const queue = getNotificationQueue();
      if (!queue) {
        return;
      }

      const normalizedText = result.message.text.replace(/\s+/g, " ").trim() || "New message";
      const textPreview =
        normalizedText.length > 200 ? `${normalizedText.slice(0, 197)}...` : normalizedText;

      await queue.add(JOB_NAME.CHAT_MESSAGE, {
        conversationId: result.message.conversationId,
        messageId: result.message.id,
        senderId: sender.id,
        senderRole: sender.role,
        senderName: sender.role === "guest" ? sender.name : sender.name || "Reception",
        recipientUserId,
        textPreview,
      });
    } catch (err: unknown) {
      logger.warn(
        {
          err,
          conversationId: result.message.conversationId,
          messageId: result.message.id,
          recipientUserId,
        },
        "failed enqueueing offline chat.message notification",
      );
    }
  };

  // Authenticate connections using the httpOnly `access_token` cookie.
  io.use((socket, next) => {
    const cookies = parseCookies(socket.handshake.headers.cookie);
    const token = cookies.access_token;
    if (!token) {
      next(createAuthError(ERROR_CODE.UNAUTHENTICATED, "Authentication required"));
      return;
    }

    try {
      const user = verifyAccessToken(token, options.jwtAccessSecret);
      socket.data.user = user;
      next();
    } catch (err: unknown) {
      if (err instanceof AppError) {
        next(createAuthError(err.code, err.message));
        return;
      }
      next(createAuthError(ERROR_CODE.UNAUTHENTICATED, "Authentication failed"));
    }
  });

  io.on("connection", (socket: ChatSocket) => {
    const user = socket.data.user;
    const lastTypingStartByConv = new Map<number, number>();
    const lastTypingStopByConv = new Map<number, number>();
    const activeTypingConvs = new Set<number>();

    const joinInitialRooms = async (): Promise<void> => {
      try {
        await socket.join(userRoom(user.id));
        if (user.role === "guest") {
          const openConversation = await service.findOpenConversationForGuest(user.id);
          if (openConversation) {
            await socket.join(conversationRoom(openConversation.id));
          }
        } else {
          await socket.join(STAFF_ROOM);
        }
      } catch (err: unknown) {
        logger.error({ err, userId: user.id, role: user.role }, "failed joining initial rooms");
      }
    };

    const initialJoinPromise = joinInitialRooms();

    const ensureConversationRoom = async (conversationId: number): Promise<void> => {
      const room = conversationRoom(conversationId);
      if (!socket.rooms.has(room)) {
        await socket.join(room);
      }
    };

    socket.on("conversation:join", async (payload, ack) => {
      await initialJoinPromise;
      const parsed = conversationIdPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.VALIDATION_ERROR,
              message: parsed.error.issues[0]?.message ?? "Invalid conversationId",
            },
          });
        }
        return;
      }

      try {
        await service.verifyConversationAccess(user, parsed.data.conversationId);
        await ensureConversationRoom(parsed.data.conversationId);
        if (typeof ack === "function") {
          ack({ ok: true });
        }
      } catch (err: unknown) {
        if (typeof ack === "function") {
          ack(toSocketError(err));
        }
      }
    });

    socket.on("message:send", async (payload, ack) => {
      await initialJoinPromise;

      const allowed = await rateLimiter.consume(user.id);
      if (!allowed) {
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.RATE_LIMITED,
              message: "Rate limit exceeded: max 30 messages per minute",
            },
          });
        }
        return;
      }

      const parsed = sendMessageSchema.safeParse(payload);
      if (!parsed.success) {
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.VALIDATION_ERROR,
              message: parsed.error.issues[0]?.message ?? "Invalid message payload",
            },
          });
        }
        return;
      }

      try {
        const result = await service.sendMessage(user, parsed.data);
        const room = conversationRoom(result.message.conversationId);
        await ensureConversationRoom(result.message.conversationId);

        if (activeTypingConvs.delete(result.message.conversationId)) {
          lastTypingStartByConv.delete(result.message.conversationId);
          socket.to(room).emit("typing", {
            conversationId: result.message.conversationId,
            userId: user.id,
            isTyping: false,
          });
        }

        if (typeof ack === "function") {
          ack(result.message);
        }

        io.to(room).emit("message:new", result.message);
        io.to(STAFF_ROOM).emit("conversation:updated", result.conversation);
        void enqueueOfflineChatNotification(result, user);
      } catch (err: unknown) {
        if (err instanceof AppError) {
          logger.warn(
            { err: err.message, code: err.code, userId: user.id },
            "message:send rejected",
          );
        } else {
          logger.error({ err, userId: user.id }, "message:send failed");
        }
        if (typeof ack === "function") {
          ack(toSocketError(err));
        }
      }
    });

    socket.on("typing:start", async (payload) => {
      await initialJoinPromise;
      const parsed = conversationIdPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        return;
      }

      const { conversationId } = parsed.data;
      try {
        await service.verifyConversationAccess(user, conversationId);
        await ensureConversationRoom(conversationId);
      } catch {
        return;
      }

      const now = Date.now();
      const lastStart = lastTypingStartByConv.get(conversationId) ?? 0;
      if (now - lastStart < typingThrottleMs) {
        return;
      }

      lastTypingStartByConv.set(conversationId, now);
      activeTypingConvs.add(conversationId);
      socket.to(conversationRoom(conversationId)).emit("typing", {
        conversationId,
        userId: user.id,
        isTyping: true,
      });
    });

    socket.on("typing:stop", async (payload) => {
      await initialJoinPromise;
      const parsed = conversationIdPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        return;
      }

      const { conversationId } = parsed.data;
      try {
        await service.verifyConversationAccess(user, conversationId);
        await ensureConversationRoom(conversationId);
      } catch {
        return;
      }

      const now = Date.now();
      const wasActive = activeTypingConvs.delete(conversationId);
      lastTypingStartByConv.delete(conversationId);
      const lastStop = lastTypingStopByConv.get(conversationId) ?? 0;
      if (!wasActive && now - lastStop < DEFAULT_TYPING_STOP_THROTTLE_MS) {
        return;
      }

      lastTypingStopByConv.set(conversationId, now);
      socket.to(conversationRoom(conversationId)).emit("typing", {
        conversationId,
        userId: user.id,
        isTyping: false,
      });
    });

    socket.on("conversation:read", async (payload, ack) => {
      await initialJoinPromise;
      const parsed = conversationIdPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.VALIDATION_ERROR,
              message: parsed.error.issues[0]?.message ?? "Invalid conversationId",
            },
          });
        }
        return;
      }

      try {
        const updated = await service.markConversationRead(user, parsed.data.conversationId);
        await ensureConversationRoom(parsed.data.conversationId);

        if (user.role === "staff" || user.role === "admin") {
          io.to(STAFF_ROOM).emit("conversation:updated", updated);
        }

        if (typeof ack === "function") {
          ack({ ok: true });
        }
      } catch (err: unknown) {
        if (typeof ack === "function") {
          ack(toSocketError(err));
        }
      }
    });

    const parseAndAuthorizeCall = async <T extends { conversationId: number }>(
      payload: unknown,
      schema: z.ZodType<T>,
      ack?: (response: SimpleAckPayload) => void,
    ): Promise<T | null> => {
      await initialJoinPromise;
      const parsed = schema.safeParse(payload);
      if (!parsed.success) {
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.VALIDATION_ERROR,
              message: parsed.error.issues[0]?.message ?? "Invalid call payload",
            },
          });
        }
        return null;
      }

      try {
        await service.verifyConversationAccess(user, parsed.data.conversationId);
        await ensureConversationRoom(parsed.data.conversationId);
        return parsed.data;
      } catch (err: unknown) {
        if (typeof ack === "function") {
          ack(toSocketError(err));
        }
        return null;
      }
    };

    const endCallIfAnswered = async (
      active: ActiveCallState,
      endedByUser: AuthUser,
    ): Promise<void> => {
      if (active.answeredAtMs === null) {
        return;
      }
      const durationSeconds = Math.max(0, Math.floor((Date.now() - active.answeredAtMs) / 1000));
      try {
        await service.recordCallEndedMessage(endedByUser, active.conversationId, durationSeconds);
      } catch (err: unknown) {
        logger.error(
          { err, conversationId: active.conversationId, userId: endedByUser.id },
          "failed storing call ended system message",
        );
      }
    };

    socket.on("call:offer", async (payload, ack) => {
      const data = await parseAndAuthorizeCall(payload, callSdpPayloadSchema, ack);
      if (!data) {
        return;
      }

      const { conversationId, sdp } = data;
      if (activeCalls.has(conversationId)) {
        socket.emit("call:rejected", { conversationId, reason: "busy" });
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.INVALID_STATE,
              message: "Call already in progress",
            },
          });
        }
        return;
      }

      activeCalls.set(conversationId, {
        conversationId,
        callerSocketId: socket.id,
        callerUserId: user.id,
        calleeSocketId: null,
        calleeUserId: null,
        answeredAtMs: null,
      });

      socket.to(conversationRoom(conversationId)).emit("call:incoming", {
        conversationId,
        fromUserId: user.id,
        sdp,
      });
      if (typeof ack === "function") {
        ack({ ok: true });
      }
    });

    socket.on("call:answer", async (payload, ack) => {
      const data = await parseAndAuthorizeCall(payload, callSdpPayloadSchema, ack);
      if (!data) {
        return;
      }

      const { conversationId, sdp } = data;
      const active = activeCalls.get(conversationId);
      if (!active) {
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.NOT_FOUND,
              message: "No active call for conversation",
            },
          });
        }
        return;
      }
      if (active.answeredAtMs !== null) {
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.INVALID_STATE,
              message: "Call already answered",
            },
          });
        }
        return;
      }

      active.calleeSocketId = socket.id;
      active.calleeUserId = user.id;
      active.answeredAtMs = Date.now();

      socket.to(conversationRoom(conversationId)).emit("call:answered", {
        conversationId,
        sdp,
      });
      if (typeof ack === "function") {
        ack({ ok: true });
      }
    });

    socket.on("call:ice", async (payload, ack) => {
      const data = await parseAndAuthorizeCall(payload, callIcePayloadSchema, ack);
      if (!data) {
        return;
      }

      const { conversationId, candidate } = data;
      if (!activeCalls.has(conversationId)) {
        if (typeof ack === "function") {
          ack({
            error: {
              code: ERROR_CODE.NOT_FOUND,
              message: "No active call for conversation",
            },
          });
        }
        return;
      }

      socket.to(conversationRoom(conversationId)).emit("call:ice", {
        conversationId,
        candidate,
      });
      if (typeof ack === "function") {
        ack({ ok: true });
      }
    });

    socket.on("call:reject", async (payload, ack) => {
      const data = await parseAndAuthorizeCall(payload, conversationIdPayloadSchema, ack);
      if (!data) {
        return;
      }

      const { conversationId } = data;
      activeCalls.delete(conversationId);
      socket.to(conversationRoom(conversationId)).emit("call:rejected", { conversationId });
      if (typeof ack === "function") {
        ack({ ok: true });
      }
    });

    socket.on("call:end", async (payload, ack) => {
      const data = await parseAndAuthorizeCall(payload, conversationIdPayloadSchema, ack);
      if (!data) {
        return;
      }

      const { conversationId } = data;
      const active = activeCalls.get(conversationId);
      if (active) {
        activeCalls.delete(conversationId);
        socket.to(conversationRoom(conversationId)).emit("call:ended", { conversationId });
        await endCallIfAnswered(active, user);
      }

      if (typeof ack === "function") {
        ack({ ok: true });
      }
    });

    socket.on("disconnect", () => {
      for (const conversationId of activeTypingConvs) {
        socket.to(conversationRoom(conversationId)).emit("typing", {
          conversationId,
          userId: user.id,
          isTyping: false,
        });
      }
      activeTypingConvs.clear();
      lastTypingStartByConv.clear();
      lastTypingStopByConv.clear();

      for (const [conversationId, active] of activeCalls.entries()) {
        if (active.callerSocketId === socket.id || active.calleeSocketId === socket.id) {
          activeCalls.delete(conversationId);
          socket.to(conversationRoom(conversationId)).emit("call:ended", { conversationId });
          void endCallIfAnswered(active, user);
        }
      }
    });
  });

  const close = async (): Promise<void> => {
    activeCalls.clear();
    io.disconnectSockets(true);
    await new Promise<void>((resolve) => {
      io.close(() => resolve());
    });
    const redisClosers: Promise<unknown>[] = [];
    if (ownedSubClient) {
      redisClosers.push(ownedSubClient.quit().catch(() => ownedSubClient?.disconnect()));
    }
    if (ownedPubClient) {
      redisClosers.push(ownedPubClient.quit().catch(() => ownedPubClient?.disconnect()));
    }
    if (redisClosers.length > 0) {
      await Promise.allSettled(redisClosers);
    }
  };

  return { io, close };
}
