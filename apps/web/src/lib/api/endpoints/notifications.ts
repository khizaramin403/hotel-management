import { successResponseSchema, type PushSubscriptionInput } from "@hotel/shared";
import { z } from "zod";
import { apiClient } from "../client";
import { parseApiResponse } from "../parseResponse";

const pushPublicKeyEnvelopeSchema = successResponseSchema(
  z.object({
    publicKey: z.string().min(1),
  }),
);

export async function getPushPublicKey(): Promise<string> {
  const response = await apiClient.get("/notifications/push/public-key");
  const parsed = parseApiResponse(
    pushPublicKeyEnvelopeSchema,
    response.data,
    "GET /notifications/push/public-key",
  );
  return parsed.data.publicKey;
}

export async function subscribePush(subscription: PushSubscriptionInput): Promise<void> {
  await apiClient.post("/notifications/push/subscribe", subscription);
}

export async function unsubscribePush(endpoint: string): Promise<void> {
  await apiClient.delete("/notifications/push/subscribe", {
    data: { endpoint },
  });
}
