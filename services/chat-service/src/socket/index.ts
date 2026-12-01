import type http from "node:http";
import {
  AppError,
  createLogger,
  createRedis,
  parseAllowedOrigins,
  parseCookies,
  verifyAccessToken,
  type AuthUser,
  type Logger,
} from "@hotel/service-kit";
import {
  ERROR_CODE,
  idSchema,
  sendMessageSchema,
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

const conversationIdPayloadSchema = z.object({
  conversationId: idSchema,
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
}

export interface ServerToClientEvents {
  "message:new": (message: Message) => void;
  typing: (payload: { conversationId: number; userId: number; isTyping: boolean }) => void;
  "conversation:updated": (conversation: Conversation) => void;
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

export interface ChatSocketServerOptions {
  db: DbExecutor;
  conversationService?: ConversationService;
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
    });
  });

  const close = async (): Promise<void> => {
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
