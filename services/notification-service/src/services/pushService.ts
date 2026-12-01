import { AppError, type Logger } from "@hotel/service-kit";
import { ERROR_CODE, type PushSubscriptionInput } from "@hotel/shared";
import { sendNotification as sendWebPushNotification } from "web-push";
import {
  pushSubscriptionModel,
  type PushSubscriptionRecord,
} from "../models/pushSubscriptionModel";
import type { DbExecutor } from "../models/types";

export interface VapidConfig {
  publicKey?: string;
  privateKey?: string;
  subject?: string;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

export interface WebPushSendResult {
  statusCode: number;
}

export interface PushTransport {
  sendNotification(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
  ): Promise<WebPushSendResult>;
}

export interface SendPushSummary {
  attempted: number;
  sent: number;
  removed: number;
  failed: number;
  lastError: unknown;
}

export interface PushService {
  getPublicKey(): string;
  subscribe(userId: number, input: PushSubscriptionInput): Promise<PushSubscriptionRecord>;
  unsubscribe(userId: number, endpoint: string): Promise<boolean>;
  sendPushToUser(userId: number, payload: PushPayload): Promise<SendPushSummary>;
}

export interface CreatePushServiceOptions {
  db: DbExecutor;
  vapidConfig?: VapidConfig;
  transport?: PushTransport;
  logger?: Logger;
}

function getPushErrorStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : undefined;
}

/** Creates a `web-push` transport configured with explicit VAPID credentials. */
export function createWebPushTransport(config: {
  publicKey: string;
  privateKey: string;
  subject: string;
}): PushTransport {
  return {
    async sendNotification(subscription, payload) {
      const result = await sendWebPushNotification(subscription, payload, {
        vapidDetails: {
          subject: config.subject,
          publicKey: config.publicKey,
          privateKey: config.privateKey,
        },
      });
      return { statusCode: result.statusCode };
    },
  };
}

/** Creates the Web Push subscription & delivery service backed by Postgres. */
export function createPushService(options: CreatePushServiceOptions): PushService {
  const publicKey = options.vapidConfig?.publicKey?.trim() ?? "";
  const privateKey = options.vapidConfig?.privateKey?.trim() ?? "";
  const subject = options.vapidConfig?.subject?.trim() || "mailto:noreply@hotel.local";

  const activeTransport: PushTransport | null =
    options.transport ??
    (publicKey.length > 0 && privateKey.length > 0
      ? createWebPushTransport({ publicKey, privateKey, subject })
      : null);

  return {
    getPublicKey(): string {
      if (!publicKey) {
        throw new AppError(
          500,
          ERROR_CODE.INTERNAL_ERROR,
          "Web push notifications are not configured",
        );
      }
      return publicKey;
    },

    async subscribe(userId: number, input: PushSubscriptionInput): Promise<PushSubscriptionRecord> {
      return pushSubscriptionModel.upsert(options.db, {
        userId,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
      });
    },

    async unsubscribe(userId: number, endpoint: string): Promise<boolean> {
      return pushSubscriptionModel.deleteByUserAndEndpoint(options.db, userId, endpoint);
    },

    async sendPushToUser(userId: number, payload: PushPayload): Promise<SendPushSummary> {
      const subscriptions = await pushSubscriptionModel.findByUserId(options.db, userId);
      if (subscriptions.length === 0) {
        return { attempted: 0, sent: 0, removed: 0, failed: 0, lastError: null };
      }

      if (!activeTransport) {
        options.logger?.warn(
          { userId, subscriptionCount: subscriptions.length },
          "skipping web push delivery: VAPID keys not configured",
        );
        return { attempted: 0, sent: 0, removed: 0, failed: 0, lastError: null };
      }

      const serializedPayload = JSON.stringify(payload);
      let sent = 0;
      let removed = 0;
      let failed = 0;
      let lastError: unknown = null;

      for (const subscription of subscriptions) {
        try {
          await activeTransport.sendNotification(
            {
              endpoint: subscription.endpoint,
              keys: {
                p256dh: subscription.p256dh,
                auth: subscription.auth,
              },
            },
            serializedPayload,
          );
          sent += 1;
        } catch (err: unknown) {
          const statusCode = getPushErrorStatusCode(err);
          if (statusCode === 404 || statusCode === 410) {
            await pushSubscriptionModel.deleteByEndpoint(options.db, subscription.endpoint);
            removed += 1;
            options.logger?.info(
              { userId, subscriptionId: subscription.id, statusCode },
              "deleted expired push subscription",
            );
            continue;
          }

          failed += 1;
          lastError = err;
          options.logger?.error(
            { userId, subscriptionId: subscription.id, statusCode, err },
            "web push delivery failed",
          );
        }
      }

      return {
        attempted: subscriptions.length,
        sent,
        removed,
        failed,
        lastError,
      };
    },
  };
}
