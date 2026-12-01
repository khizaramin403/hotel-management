import type { AuthUser } from "@hotel/service-kit";
import { ConflictError } from "@hotel/service-kit";
import { getEnv } from "../config/env";
import { conversationModel } from "../models/conversationModel";
import type { DbExecutor } from "../models/types";
import { createConversationService } from "./conversationService";

describe("conversationService and chat env guards", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("recovers from concurrent unique-index race (23505) in getOrCreateConversation", async () => {
    const existingConv = {
      id: 42,
      guestId: 7,
      guestName: "Sara Khan",
      staffId: null,
      status: "open" as const,
      lastMessage: null,
      unreadCount: 0,
    };

    const findSpy = jest
      .spyOn(conversationModel, "findOpenByGuest")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingConv);

    const createSpy = jest
      .spyOn(conversationModel, "create")
      .mockRejectedValueOnce(Object.assign(new Error("duplicate key"), { code: "23505" }));

    const service = createConversationService({} as DbExecutor);
    const guest: AuthUser = {
      id: 7,
      role: "guest",
      name: "Sara Khan",
      email: "sara@example.com",
    };

    const result = await service.getOrCreateConversation(guest);

    expect(result).toEqual({ conversation: existingConv, isNew: false });
    expect(findSpy).toHaveBeenCalledTimes(2);
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects sendMessage when conversation is closed", async () => {
    jest.spyOn(conversationModel, "findById").mockResolvedValueOnce({
      id: 9,
      guestId: 7,
      guestName: "Sara Khan",
      staffId: 2,
      status: "closed",
      lastMessage: null,
      unreadCount: 0,
    });

    const service = createConversationService({} as DbExecutor);
    await expect(
      service.sendMessage(
        { id: 7, role: "guest", name: "Sara Khan", email: "sara@example.com" },
        { conversationId: 9, text: "Hello" },
      ),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("rejects default dev TURN_SECRET when NODE_ENV is production", () => {
    expect(() =>
      getEnv({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://u:p@localhost:5432/db",
        JWT_ACCESS_SECRET: "prod-jwt-secret",
        TURN_SECRET: "hotel_dev_turn_secret",
      }),
    ).toThrow(/TURN_SECRET/);
  });
});
