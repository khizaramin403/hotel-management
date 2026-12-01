import { RealSocket } from "./realSocket";
import type { SocketClient } from "./types";

const DEFAULT_SOCKET_URL = "http://localhost:8080";

function parseEnabledMockModules(rawValue: string | undefined): Set<string> {
  if (!rawValue) {
    return new Set();
  }
  return new Set(
    rawValue
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0),
  );
}

export function isChatMockEnabled(): boolean {
  return (
    process.env.NEXT_PUBLIC_USE_MOCKS === "true" &&
    parseEnabledMockModules(process.env.NEXT_PUBLIC_MOCK_MODULES).has("chat")
  );
}

export function getSocketUrl(): string {
  const configured = process.env.NEXT_PUBLIC_SOCKET_URL?.trim();
  if (configured && configured.length > 0) {
    return configured;
  }
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin;
  }
  return process.env.NODE_ENV === "production" ? "" : DEFAULT_SOCKET_URL;
}

export function createSocketClient(): SocketClient {
  if (process.env.NEXT_PUBLIC_USE_MOCKS === "true" && isChatMockEnabled()) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { MockSocket } = require("@/mocks/socket") as typeof import("@/mocks/socket");
    return new MockSocket();
  }
  return new RealSocket(getSocketUrl());
}

export { RealSocket } from "./realSocket";
export {
  clearConversationUnreadInCache,
  upsertConversationInCache,
  upsertMessageInCache,
} from "./chatCache";
export type {
  CallAnsweredPayload,
  CallIcePayload,
  CallIncomingPayload,
  CallStatePayload,
  ClientSocketEventName,
  ServerSocketEventName,
  ServerSocketHandler,
  SocketAckResponses,
  SocketClient,
  SocketClientToServerEvents,
  SocketServerCustomEvents,
  SocketServerToClientEvents,
  TypingEventPayload,
} from "./types";
