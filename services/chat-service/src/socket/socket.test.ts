import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  ConflictError,
  createLogger,
  ForbiddenError,
  NotFoundError,
  type AuthUser,
} from "@hotel/service-kit";
import { ERROR_CODE, type Conversation, type Message, type Role } from "@hotel/shared";
import type Redis from "ioredis";
import type { Pool } from "pg";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import {
  formatCallDuration,
  type ConversationService,
} from "../services/conversationService";
import { createChatSocketServer, type ChatSocketHandle } from "./index";

const TEST_ACCESS_SECRET = "chat-socket-test-access-secret-123";

function signTestAccessJwt(options: {
  id: number;
  role: Role;
  name: string;
  email?: string;
  expiresInSeconds?: number;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + (options.expiresInSeconds ?? 900);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      id: options.id,
      role: options.role,
      name: options.name,
      email: options.email ?? `user-${options.id}@example.com`,
      iat: nowSec,
      exp,
    }),
  ).toString("base64url");
  const signature = crypto
    .createHmac("sha256", TEST_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function createInMemoryConversationService(): {
  service: ConversationService;
  conversations: Map<number, Conversation>;
  messages: Message[];
  readMarkers: Map<string, number>;
  seedConversation: (conv: Conversation) => void;
} {
  const conversations = new Map<number, Conversation>();
  const messages: Message[] = [];
  const readMarkers = new Map<string, number>();
  let nextMessageId = 1;
  let nextConvId = 1;

  const assertAccess = (user: AuthUser, conversationId: number): Conversation => {
    const conv = conversations.get(conversationId);
    if (!conv) {
      throw new NotFoundError("Conversation not found");
    }
    if (user.role === "guest" && conv.guestId !== user.id) {
      throw new ForbiddenError("Access denied");
    }
    return conv;
  };

  const computeStaffUnread = (conv: Conversation): number => {
    let maxStaffRead = 0;
    for (const [key, lastReadId] of readMarkers.entries()) {
      const [convIdStr, userIdStr] = key.split(":");
      if (Number(convIdStr) === conv.id && Number(userIdStr) !== conv.guestId) {
        if (lastReadId > maxStaffRead) {
          maxStaffRead = lastReadId;
        }
      }
    }
    return messages.filter(
      (m) => m.conversationId === conv.id && m.senderRole === "guest" && m.id > maxStaffRead,
    ).length;
  };

  const service: ConversationService = {
    async getOrCreateConversation(user) {
      for (const conv of conversations.values()) {
        if (conv.guestId === user.id && conv.status === "open") {
          return { conversation: conv, isNew: false };
        }
      }
      const createdConv: Conversation = {
        id: nextConvId++,
        guestId: user.id,
        guestName: user.name,
        staffId: null,
        status: "open",
        lastMessage: null,
        unreadCount: 0,
      };
      conversations.set(createdConv.id, createdConv);
      return { conversation: createdConv, isNew: true };
    },

    async findOpenConversationForGuest(guestId) {
      for (const conv of conversations.values()) {
        if (conv.guestId === guestId && conv.status === "open") {
          return conv;
        }
      }
      return null;
    },

    async verifyConversationAccess(user, conversationId) {
      return assertAccess(user, conversationId);
    },

    async listConversations(user, page, limit) {
      const all = Array.from(conversations.values()).filter((c) =>
        user.role === "guest" ? c.guestId === user.id : c.status === "open",
      );
      return {
        items: all.slice((page - 1) * limit, page * limit),
        meta: {
          page,
          limit,
          total: all.length,
          totalPages: Math.ceil(all.length / limit),
        },
      };
    },

    async listMessages(user, conversationId, cursor, limit) {
      assertAccess(user, conversationId);
      const filtered = messages
        .filter((m) => m.conversationId === conversationId && (cursor === undefined || m.id < cursor))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit);
      const nextCursor =
        filtered.length === limit && filtered.length > 0
          ? (filtered[filtered.length - 1]?.id ?? null)
          : null;
      return { items: filtered, meta: { nextCursor } };
    },

    async sendMessage(user, input) {
      const conv = assertAccess(user, input.conversationId);
      if (conv.status === "closed") {
        throw new ConflictError("Conversation is closed", ERROR_CODE.INVALID_STATE);
      }

      const msg: Message = {
        id: nextMessageId++,
        conversationId: input.conversationId,
        senderId: user.id,
        senderRole: user.role,
        text: input.text,
        createdAt: new Date().toISOString(),
      };
      messages.push(msg);

      if ((user.role === "staff" || user.role === "admin") && conv.staffId === null) {
        conv.staffId = user.id;
      }
      conv.lastMessage = { text: msg.text, createdAt: msg.createdAt };
      readMarkers.set(`${conv.id}:${user.id}`, msg.id);

      const updated: Conversation = {
        ...conv,
        unreadCount: computeStaffUnread(conv),
      };
      conversations.set(conv.id, updated);
      return { message: msg, conversation: updated };
    },

    async markConversationRead(user, conversationId) {
      const conv = assertAccess(user, conversationId);
      const latestMsg = messages
        .filter((m) => m.conversationId === conversationId)
        .reduce((max, m) => Math.max(max, m.id), 0);
      if (latestMsg > 0) {
        const key = `${conversationId}:${user.id}`;
        const prev = readMarkers.get(key) ?? 0;
        readMarkers.set(key, Math.max(prev, latestMsg));
      }
      const updated: Conversation = {
        ...conv,
        unreadCount: computeStaffUnread(conv),
      };
      conversations.set(conv.id, updated);
      return updated;
    },

    async recordCallEndedMessage(user, conversationId, durationSeconds) {
      const conv = assertAccess(user, conversationId);
      const msg: Message = {
        id: nextMessageId++,
        conversationId,
        senderId: user.id,
        senderRole: user.role,
        text: `Call ended ${formatCallDuration(durationSeconds)}`,
        createdAt: new Date().toISOString(),
      };
      messages.push(msg);
      conv.lastMessage = { text: msg.text, createdAt: msg.createdAt };
      conversations.set(conv.id, conv);
      return msg;
    },
  };

  return {
    service,
    conversations,
    messages,
    readMarkers,
    seedConversation(conv: Conversation) {
      conversations.set(conv.id, conv);
      if (conv.id >= nextConvId) {
        nextConvId = conv.id + 1;
      }
    },
  };
}

function connectSocket(
  url: string,
  cookie?: string,
): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const client = createClient(url, {
      path: "/socket.io",
      transports: ["websocket"],
      forceNew: true,
      reconnection: false,
      extraHeaders: cookie ? { cookie } : undefined,
    });

    const onConnect = (): void => {
      cleanup();
      resolve(client);
    };
    const onError = (err: Error): void => {
      cleanup();
      client.close();
      reject(err);
    };
    const cleanup = (): void => {
      client.off("connect", onConnect);
      client.off("connect_error", onError);
    };

    client.on("connect", onConnect);
    client.on("connect_error", onError);
  });
}

function waitForEvent<T>(socket: ClientSocket, event: string, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for event "${event}"`));
    }, timeoutMs);
    const handler = (payload: T): void => {
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(payload);
    };
    socket.on(event, handler);
  });
}

describe("chat-service Socket.IO server", () => {
  const logger = createLogger("chat-socket-test", { level: "silent", pretty: false });
  let httpServer: http.Server;
  let socketHandle: ChatSocketHandle;
  let baseUrl: string;
  let store: ReturnType<typeof createInMemoryConversationService>;
  const openClients: ClientSocket[] = [];

  beforeEach(async () => {
    store = createInMemoryConversationService();
    store.seedConversation({
      id: 101,
      guestId: 1001,
      guestName: "Alice Guest",
      staffId: null,
      status: "open",
      lastMessage: null,
      unreadCount: 0,
    });
    store.seedConversation({
      id: 102,
      guestId: 1002,
      guestName: "Bob Guest",
      staffId: null,
      status: "open",
      lastMessage: null,
      unreadCount: 0,
    });

    httpServer = http.createServer();
    socketHandle = createChatSocketServer(httpServer, {
      db: {} as Pool,
      conversationService: store.service,
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      jwtAccessSecret: TEST_ACCESS_SECRET,
      logger,
      useRedisAdapter: false,
      typingThrottleMs: 150,
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    while (openClients.length > 0) {
      const c = openClients.pop();
      c?.close();
    }
    await socketHandle.close();
  });

  it("rejects unauthenticated connections (missing, invalid, or expired token)", async () => {
    await expect(connectSocket(baseUrl)).rejects.toThrow("Authentication required");
    await expect(connectSocket(baseUrl, "access_token=not-a-valid-jwt")).rejects.toThrow(
      "Invalid access token",
    );

    const expiredToken = signTestAccessJwt({
      id: 1001,
      role: "guest",
      name: "Alice Guest",
      expiresInSeconds: -10,
    });
    await expect(connectSocket(baseUrl, `access_token=${expiredToken}`)).rejects.toThrow(
      "Access token expired",
    );
  });

  it("allows guest and staff to exchange messages, updates read markers, and broadcasts conversation:updated", async () => {
    const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const staffToken = signTestAccessJwt({ id: 2001, role: "staff", name: "Reception Staff" });

    const guestSocket = await connectSocket(baseUrl, `access_token=${guestToken}`);
    const staffSocket = await connectSocket(baseUrl, `access_token=${staffToken}`);
    openClients.push(guestSocket, staffSocket);

    // Staff joins conversation:101 on demand via conversation:read
    const readAck = await staffSocket.emitWithAck("conversation:read", { conversationId: 101 });
    expect(readAck).toEqual({ ok: true });

    // Guest sends message -> guest receives ack Message, staff receives message:new & conversation:updated
    const staffNewMsgPromise = waitForEvent<Message>(staffSocket, "message:new");
    const staffConvUpdatedPromise = waitForEvent<Conversation>(staffSocket, "conversation:updated");

    const guestAck = (await guestSocket.emitWithAck("message:send", {
      conversationId: 101,
      text: "Hello reception, can I request extra pillows?",
    })) as Message;

    expect(guestAck.conversationId).toBe(101);
    expect(guestAck.senderId).toBe(1001);
    expect(guestAck.senderRole).toBe("guest");
    expect(guestAck.text).toBe("Hello reception, can I request extra pillows?");

    const staffReceivedMsg = await staffNewMsgPromise;
    expect(staffReceivedMsg).toEqual(guestAck);

    const updatedConv = await staffConvUpdatedPromise;
    expect(updatedConv.id).toBe(101);
    expect(updatedConv.lastMessage?.text).toBe("Hello reception, can I request extra pillows?");
    expect(updatedConv.unreadCount).toBe(1);

    // Staff reads the conversation -> unreadCount resets to 0
    const staffReadUpdatedPromise = waitForEvent<Conversation>(staffSocket, "conversation:updated");
    await staffSocket.emitWithAck("conversation:read", { conversationId: 101 });
    const readConv = await staffReadUpdatedPromise;
    expect(readConv.unreadCount).toBe(0);

    // Staff replies -> guest receives message:new
    const guestNewMsgPromise = waitForEvent<Message>(guestSocket, "message:new");
    const staffAck = (await staffSocket.emitWithAck("message:send", {
      conversationId: 101,
      text: "Of course, sending them to your room now.",
    })) as Message;

    expect(staffAck.senderId).toBe(2001);
    expect(staffAck.senderRole).toBe("staff");

    const guestReceivedMsg = await guestNewMsgPromise;
    expect(guestReceivedMsg).toEqual(staffAck);
  });

  it("denies another guest from sending, reading, or joining someone else's conversation", async () => {
    const aliceToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const bobToken = signTestAccessJwt({ id: 1002, role: "guest", name: "Bob Guest" });

    const aliceSocket = await connectSocket(baseUrl, `access_token=${aliceToken}`);
    const bobSocket = await connectSocket(baseUrl, `access_token=${bobToken}`);
    openClients.push(aliceSocket, bobSocket);

    let aliceReceivedForeignMsg = false;
    aliceSocket.on("message:new", () => {
      aliceReceivedForeignMsg = true;
    });

    const sendRes = (await bobSocket.emitWithAck("message:send", {
      conversationId: 101,
      text: "Trying to intrude",
    })) as { error: { code: string; message: string } };
    expect(sendRes.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const readRes = (await bobSocket.emitWithAck("conversation:read", {
      conversationId: 101,
    })) as { error: { code: string; message: string } };
    expect(readRes.error.code).toBe(ERROR_CODE.FORBIDDEN);

    const joinRes = (await bobSocket.emitWithAck("conversation:join", {
      conversationId: 101,
    })) as { error: { code: string; message: string } };
    expect(joinRes.error.code).toBe(ERROR_CODE.FORBIDDEN);

    // Wait briefly to confirm Alice received nothing
    await new Promise((r) => setTimeout(r, 80));
    expect(aliceReceivedForeignMsg).toBe(false);
  });

  it("validates message text (1 to 2000 characters) with the shared schema", async () => {
    const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const guestSocket = await connectSocket(baseUrl, `access_token=${guestToken}`);
    openClients.push(guestSocket);

    // Empty / whitespace-only rejected
    const emptyRes = (await guestSocket.emitWithAck("message:send", {
      conversationId: 101,
      text: "   ",
    })) as { error: { code: string } };
    expect(emptyRes.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    // Over 2000 chars rejected
    const longRes = (await guestSocket.emitWithAck("message:send", {
      conversationId: 101,
      text: "a".repeat(2001),
    })) as { error: { code: string } };
    expect(longRes.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("rate-limits message:send to 30 per minute per user", async () => {
    const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const guestSocket = await connectSocket(baseUrl, `access_token=${guestToken}`);
    openClients.push(guestSocket);

    // 30 messages succeed; 31st is rate-limited
    for (let i = 1; i <= 30; i += 1) {
      const okRes = (await guestSocket.emitWithAck("message:send", {
        conversationId: 101,
        text: `Message ${i}`,
      })) as Message;
      expect(okRes.id).toBeGreaterThan(0);
    }

    const rateLimitedRes = (await guestSocket.emitWithAck("message:send", {
      conversationId: 101,
      text: "Message 31",
    })) as { error: { code: string } };
    expect(rateLimitedRes.error.code).toBe(ERROR_CODE.RATE_LIMITED);
  });

  it("throttles typing:start and forwards typing:stop to the conversation room", async () => {
    const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const staffToken = signTestAccessJwt({ id: 2001, role: "staff", name: "Reception Staff" });

    const guestSocket = await connectSocket(baseUrl, `access_token=${guestToken}`);
    const staffSocket = await connectSocket(baseUrl, `access_token=${staffToken}`);
    openClients.push(guestSocket, staffSocket);

    await staffSocket.emitWithAck("conversation:join", { conversationId: 101 });

    const typingEvents: Array<{ conversationId: number; userId: number; isTyping: boolean }> = [];
    staffSocket.on("typing", (payload) => {
      typingEvents.push(payload);
    });

    // Two rapid typing:start calls -> second is throttled
    guestSocket.emit("typing:start", { conversationId: 101 });
    guestSocket.emit("typing:start", { conversationId: 101 });
    await new Promise((r) => setTimeout(r, 60));
    expect(typingEvents).toEqual([{ conversationId: 101, userId: 1001, isTyping: true }]);

    // typing:stop clears active typing and emits isTyping: false
    guestSocket.emit("typing:stop", { conversationId: 101 });
    await new Promise((r) => setTimeout(r, 60));
    expect(typingEvents).toEqual([
      { conversationId: 101, userId: 1001, isTyping: true },
      { conversationId: 101, userId: 1001, isTyping: false },
    ]);
  });

  it("configures @socket.io/redis-adapter when Redis pub/sub clients are supplied", async () => {
    class MockRedisPubSub extends EventEmitter {
      async publish(): Promise<number> {
        return 1;
      }
      async subscribe(): Promise<void> {}
      async psubscribe(): Promise<void> {}
      async unsubscribe(): Promise<void> {}
      async punsubscribe(): Promise<void> {}
    }

    const adapterServer = http.createServer();
    const pubClient = new MockRedisPubSub() as unknown as Redis;
    const subClient = new MockRedisPubSub() as unknown as Redis;

    const handle = createChatSocketServer(adapterServer, {
      db: {} as Pool,
      conversationService: store.service,
      jwtAccessSecret: TEST_ACCESS_SECRET,
      logger,
      useRedisAdapter: true,
      pubClient,
      subClient,
    });

    try {
      expect(handle.io.of("/").adapter.constructor.name).toBe("RedisAdapter");
    } finally {
      await handle.close();
    }
  });

  it("relays call:offer, call:answer, call:ice, and call:end and stores 'Call ended mm:ss' when answered", async () => {
    const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const staffToken = signTestAccessJwt({ id: 2001, role: "staff", name: "Reception Staff" });

    const guestSocket = await connectSocket(baseUrl, `access_token=${guestToken}`);
    const staffSocket = await connectSocket(baseUrl, `access_token=${staffToken}`);
    openClients.push(guestSocket, staffSocket);

    await staffSocket.emitWithAck("conversation:join", { conversationId: 101 });

    // 1. call:offer -> call:incoming to staff
    const incomingPromise = waitForEvent<{
      conversationId: number;
      fromUserId: number;
      sdp: unknown;
    }>(staffSocket, "call:incoming");
    const offerAck = await guestSocket.emitWithAck("call:offer", {
      conversationId: 101,
      sdp: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
    });
    expect(offerAck).toEqual({ ok: true });
    expect(await incomingPromise).toEqual({
      conversationId: 101,
      fromUserId: 1001,
      sdp: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
    });

    // 2. call:answer -> call:answered to guest
    const answeredPromise = waitForEvent<{ conversationId: number; sdp: unknown }>(
      guestSocket,
      "call:answered",
    );
    const answerAck = await staffSocket.emitWithAck("call:answer", {
      conversationId: 101,
      sdp: { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" },
    });
    expect(answerAck).toEqual({ ok: true });
    expect(await answeredPromise).toEqual({
      conversationId: 101,
      sdp: { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" },
    });

    // 3. call:ice -> call:ice to peer
    const icePromise = waitForEvent<{ conversationId: number; candidate: unknown }>(
      staffSocket,
      "call:ice",
    );
    const iceAck = await guestSocket.emitWithAck("call:ice", {
      conversationId: 101,
      candidate: { candidate: "candidate:1 1 UDP 2130706431 127.0.0.1 50000 typ host" },
    });
    expect(iceAck).toEqual({ ok: true });
    expect(await icePromise).toEqual({
      conversationId: 101,
      candidate: { candidate: "candidate:1 1 UDP 2130706431 127.0.0.1 50000 typ host" },
    });

    // 4. call:end -> call:ended to peer and stores 'Call ended mm:ss'
    const endedPromise = waitForEvent<{ conversationId: number }>(guestSocket, "call:ended");
    const endAck = await staffSocket.emitWithAck("call:end", { conversationId: 101 });
    expect(endAck).toEqual({ ok: true });
    expect(await endedPromise).toEqual({ conversationId: 101 });

    expect(store.messages).toHaveLength(1);
    expect(store.messages[0]?.text).toMatch(/^Call ended \d{2}:\d{2}$/);
  });

  it("replies call:rejected with reason 'busy' when a call is already active and relays call:reject", async () => {
    const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const staffToken = signTestAccessJwt({ id: 2001, role: "staff", name: "Reception Staff" });

    const guestSocket = await connectSocket(baseUrl, `access_token=${guestToken}`);
    const staffSocket = await connectSocket(baseUrl, `access_token=${staffToken}`);
    openClients.push(guestSocket, staffSocket);

    await staffSocket.emitWithAck("conversation:join", { conversationId: 101 });

    // Start first call
    const incomingPromise = waitForEvent(staffSocket, "call:incoming");
    await guestSocket.emitWithAck("call:offer", {
      conversationId: 101,
      sdp: { type: "offer", sdp: "sdp-1" },
    });
    await incomingPromise;

    // Second call:offer on the same conversation -> caller gets call:rejected reason 'busy'
    const busyPromise = waitForEvent<{ conversationId: number; reason?: string }>(
      staffSocket,
      "call:rejected",
    );
    const secondOfferAck = (await staffSocket.emitWithAck("call:offer", {
      conversationId: 101,
      sdp: { type: "offer", sdp: "sdp-2" },
    })) as { error: { code: string } };
    expect(secondOfferAck.error.code).toBe(ERROR_CODE.INVALID_STATE);
    expect(await busyPromise).toEqual({ conversationId: 101, reason: "busy" });

    // Staff rejects the original call -> guest gets call:rejected and no system message is stored
    const rejectedPromise = waitForEvent<{ conversationId: number }>(guestSocket, "call:rejected");
    await staffSocket.emitWithAck("call:reject", { conversationId: 101 });
    expect(await rejectedPromise).toEqual({ conversationId: 101 });
    expect(store.messages).toHaveLength(0);
  });

  it("cleans up active call on disconnect (emits call:ended and persists Call ended mm:ss if answered)", async () => {
    const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const staffToken = signTestAccessJwt({ id: 2001, role: "staff", name: "Reception Staff" });

    const guestSocket = await connectSocket(baseUrl, `access_token=${guestToken}`);
    const staffSocket = await connectSocket(baseUrl, `access_token=${staffToken}`);
    openClients.push(guestSocket, staffSocket);

    await staffSocket.emitWithAck("conversation:join", { conversationId: 101 });

    const incomingPromise = waitForEvent(staffSocket, "call:incoming");
    await guestSocket.emitWithAck("call:offer", {
      conversationId: 101,
      sdp: { type: "offer", sdp: "offer-sdp" },
    });
    await incomingPromise;

    const answeredPromise = waitForEvent(guestSocket, "call:answered");
    await staffSocket.emitWithAck("call:answer", {
      conversationId: 101,
      sdp: { type: "answer", sdp: "answer-sdp" },
    });
    await answeredPromise;

    // Guest abruptly disconnects -> staff receives call:ended and system message is stored
    const endedPromise = waitForEvent<{ conversationId: number }>(staffSocket, "call:ended");
    guestSocket.close();
    expect(await endedPromise).toEqual({ conversationId: 101 });

    await new Promise((r) => setTimeout(r, 50));
    expect(store.messages).toHaveLength(1);
    expect(store.messages[0]?.text).toMatch(/^Call ended \d{2}:\d{2}$/);
  });

  it("rejects oversized SDP and ICE payloads", async () => {
    const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
    const guestSocket = await connectSocket(baseUrl, `access_token=${guestToken}`);
    openClients.push(guestSocket);

    const oversizedSdpRes = (await guestSocket.emitWithAck("call:offer", {
      conversationId: 101,
      sdp: { type: "offer", sdp: "x".repeat(20_000) },
    })) as { error: { code: string } };
    expect(oversizedSdpRes.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);

    const oversizedIceRes = (await guestSocket.emitWithAck("call:ice", {
      conversationId: 101,
      candidate: { candidate: "y".repeat(5_000) },
    })) as { error: { code: string } };
    expect(oversizedIceRes.error.code).toBe(ERROR_CODE.VALIDATION_ERROR);
  });

  it("enqueues chat.message push job only when the recipient is offline", async () => {
    const queueAdd = jest.fn(async () => ({ id: "job-1" }));
    const offlineServer = http.createServer();
    const offlineStore = createInMemoryConversationService();
    offlineStore.seedConversation({
      id: 301,
      guestId: 1001,
      guestName: "Alice Guest",
      staffId: 2001,
      status: "open",
      lastMessage: null,
      unreadCount: 0,
    });

    const handle = createChatSocketServer(offlineServer, {
      db: {} as Pool,
      conversationService: offlineStore.service,
      notificationQueue: { add: queueAdd },
      allowedOrigins: "http://localhost:3000,http://localhost:8080",
      jwtAccessSecret: TEST_ACCESS_SECRET,
      logger,
      useRedisAdapter: false,
    });

    await new Promise<void>((resolve) => {
      offlineServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = offlineServer.address() as AddressInfo;
    const url = `http://127.0.0.1:${addr.port}`;

    try {
      const staffToken = signTestAccessJwt({ id: 2001, role: "staff", name: "Reception Staff" });
      const staffSocket = await connectSocket(url, `access_token=${staffToken}`);
      openClients.push(staffSocket);

      // Guest 1001 is offline -> message:send by staff enqueues chat.message
      await staffSocket.emitWithAck("message:send", {
        conversationId: 301,
        text: "Welcome! Check-in opens at 2 PM.",
      });
      await new Promise((r) => setTimeout(r, 40));

      expect(queueAdd).toHaveBeenCalledTimes(1);
      expect(queueAdd).toHaveBeenCalledWith(
        "chat.message",
        expect.objectContaining({
          conversationId: 301,
          senderId: 2001,
          senderRole: "staff",
          recipientUserId: 1001,
          textPreview: "Welcome! Check-in opens at 2 PM.",
        }),
      );

      // Now guest 1001 comes online -> message:send by staff should not enqueue push
      const guestToken = signTestAccessJwt({ id: 1001, role: "guest", name: "Alice Guest" });
      const guestSocket = await connectSocket(url, `access_token=${guestToken}`);
      openClients.push(guestSocket);

      await staffSocket.emitWithAck("message:send", {
        conversationId: 301,
        text: "Can I help with luggage?",
      });
      await new Promise((r) => setTimeout(r, 40));

      expect(queueAdd).toHaveBeenCalledTimes(1);
    } finally {
      await handle.close();
      await new Promise<void>((resolve) => offlineServer.close(() => resolve()));
    }
  });
});
