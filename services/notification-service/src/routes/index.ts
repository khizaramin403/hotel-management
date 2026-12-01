import { authorize, createAuthenticate, validate } from "@hotel/service-kit";
import { pushSubscriptionSchema, pushUnsubscribeSchema } from "@hotel/shared";
import { Router } from "express";
import { createPushController, type PushController } from "../controllers/pushController";
import type { PushService } from "../services/pushService";

export interface NotificationRouterOptions {
  accessSecret?: string;
  controller?: PushController;
}

/** Builds the `/api/v1/notifications` router. */
export function createNotificationRouter(
  pushService: PushService,
  options: NotificationRouterOptions = {},
): Router {
  const router = Router();
  const authenticate = createAuthenticate({ secret: options.accessSecret });
  const pushController = options.controller ?? createPushController(pushService);

  // GET /notifications/push/public-key — logged in users fetch VAPID public key
  router.get(
    "/push/public-key",
    authenticate,
    authorize("guest", "staff", "admin"),
    pushController.getPublicKey,
  );

  // POST /notifications/push/subscribe — logged in users register/update push subscription
  router.post(
    "/push/subscribe",
    authenticate,
    authorize("guest", "staff", "admin"),
    validate(pushSubscriptionSchema, "body"),
    pushController.subscribe,
  );

  // DELETE /notifications/push/subscribe — logged in users remove their own push subscription
  router.delete(
    "/push/subscribe",
    authenticate,
    authorize("guest", "staff", "admin"),
    validate(pushUnsubscribeSchema, "body"),
    pushController.unsubscribe,
  );

  return router;
}
