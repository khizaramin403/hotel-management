import { created, ok, UnauthenticatedError } from "@hotel/service-kit";
import type { PushSubscriptionInput, PushUnsubscribeInput } from "@hotel/shared";
import type { Request, Response } from "express";
import type { PushService } from "../services/pushService";

export interface PushController {
  getPublicKey(req: Request, res: Response): void;
  subscribe(req: Request, res: Response): Promise<void>;
  unsubscribe(req: Request, res: Response): Promise<void>;
}

/** Creates route handlers for Web Push key lookup and subscription management. */
export function createPushController(pushService: PushService): PushController {
  return {
    getPublicKey(req: Request, res: Response): void {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const publicKey = pushService.getPublicKey();
      ok(res, { publicKey });
    },

    async subscribe(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const body = req.body as PushSubscriptionInput;
      const record = await pushService.subscribe(req.user.id, body);
      created(res, { id: record.id, subscribed: true });
    },

    async unsubscribe(req: Request, res: Response): Promise<void> {
      if (!req.user) {
        throw new UnauthenticatedError("Authentication required");
      }

      const body = req.body as PushUnsubscribeInput;
      await pushService.unsubscribe(req.user.id, body.endpoint);
      res.status(204).send();
    },
  };
}
