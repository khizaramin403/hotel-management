"use client";

import { useCallback, useEffect, useState } from "react";
import type { PushSubscriptionInput } from "@hotel/shared";
import { getPushPublicKey, subscribePush, unsubscribePush } from "@/lib/api/endpoints/notifications";

export type PushPermissionState = NotificationPermission | "unsupported";

export interface UsePushSubscriptionResult {
  isSupported: boolean;
  permission: PushPermissionState;
  isSubscribed: boolean;
  isLoading: boolean;
  error: string | null;
  enable: () => Promise<boolean>;
  disable: () => Promise<boolean>;
  toggle: (nextEnabled: boolean) => Promise<boolean>;
}

const SERVICE_WORKER_PATH = "/sw.js";

/** Decodes a URL-safe Base64 VAPID key into a Uint8Array for PushManager.subscribe(). */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = globalThis.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

function arrayBufferToBase64(buffer: ArrayBuffer | null): string {
  if (!buffer) {
    return "";
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return globalThis.btoa(binary);
}

function serializePushSubscription(sub: PushSubscription): PushSubscriptionInput {
  const json = typeof sub.toJSON === "function" ? sub.toJSON() : undefined;
  const p256dh =
    json?.keys?.p256dh ||
    (typeof sub.getKey === "function" ? arrayBufferToBase64(sub.getKey("p256dh")) : "");
  const auth =
    json?.keys?.auth ||
    (typeof sub.getKey === "function" ? arrayBufferToBase64(sub.getKey("auth")) : "");

  if (!sub.endpoint || !p256dh || !auth) {
    throw new Error("Push subscription keys are unavailable");
  }

  return {
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
  };
}

function checkBrowserSupport(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof navigator.serviceWorker?.register === "function" &&
    "PushManager" in window &&
    "Notification" in window &&
    typeof window.Notification !== "undefined"
  );
}

async function findExistingSubscription(): Promise<PushSubscription | null> {
  if (!checkBrowserSupport()) {
    return null;
  }

  const getReg =
    typeof navigator.serviceWorker.getRegistration === "function"
      ? await navigator.serviceWorker.getRegistration(SERVICE_WORKER_PATH)
      : undefined;

  const fallbackReg =
    getReg ??
    (typeof navigator.serviceWorker.getRegistration === "function"
      ? await navigator.serviceWorker.getRegistration()
      : undefined);

  if (!fallbackReg?.pushManager) {
    return null;
  }

  return fallbackReg.pushManager.getSubscription();
}

/** Manages Web Push permission state, service worker registration, and backend subscription syncing. */
export function usePushSubscription(): UsePushSubscriptionResult {
  const [isSupported, setIsSupported] = useState(false);
  const [permission, setPermission] = useState<PushPermissionState>("default");
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const readSnapshot = useCallback(async (): Promise<{
    isSupported: boolean;
    permission: PushPermissionState;
    isSubscribed: boolean;
  }> => {
    const supported = checkBrowserSupport();
    if (!supported) {
      return {
        isSupported: false,
        permission: "unsupported",
        isSubscribed: false,
      };
    }

    const currentPermission = window.Notification.permission;
    if (currentPermission !== "granted") {
      return {
        isSupported: true,
        permission: currentPermission,
        isSubscribed: false,
      };
    }

    try {
      const existingSub = await findExistingSubscription();
      return {
        isSupported: true,
        permission: currentPermission,
        isSubscribed: existingSub !== null,
      };
    } catch {
      return {
        isSupported: true,
        permission: currentPermission,
        isSubscribed: false,
      };
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    const syncSnapshot = () => {
      void readSnapshot().then((snapshot) => {
        if (cancelled) {
          return;
        }
        setIsSupported(snapshot.isSupported);
        setPermission(snapshot.permission);
        setIsSubscribed(snapshot.isSubscribed);
      });
    };

    syncSnapshot();

    if (typeof window !== "undefined") {
      window.addEventListener("focus", syncSnapshot);
      document.addEventListener("visibilitychange", syncSnapshot);
    }
    return () => {
      cancelled = true;
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", syncSnapshot);
        document.removeEventListener("visibilitychange", syncSnapshot);
      }
    };
  }, [readSnapshot]);

  const enable = useCallback(async (): Promise<boolean> => {
    const supported = checkBrowserSupport();
    setIsSupported(supported);
    if (!supported) {
      setPermission("unsupported");
      setError("Push notifications are not supported in this browser.");
      return false;
    }

    setError(null);
    setIsLoading(true);

    try {
      let currentPermission = window.Notification.permission;
      if (currentPermission === "default") {
        currentPermission = await window.Notification.requestPermission();
      }
      setPermission(currentPermission);

      if (currentPermission !== "granted") {
        setIsSubscribed(false);
        return false;
      }

      const publicKey = await getPushPublicKey();
      const registration = await navigator.serviceWorker.register(SERVICE_WORKER_PATH);
      if (!registration.pushManager) {
        throw new Error("PushManager is unavailable");
      }

      let sub = await registration.pushManager.getSubscription();
      if (!sub) {
        sub = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        });
      }

      const payload = serializePushSubscription(sub);
      await subscribePush(payload);
      setIsSubscribed(true);
      return true;
    } catch {
      setError("Could not enable notifications. Check your connection and try again.");
      return false;
    } finally {
      setIsLoading(false);
    }
  }, []);

  const disable = useCallback(async (): Promise<boolean> => {
    setError(null);
    setIsLoading(true);

    try {
      const existingSub = await findExistingSubscription();
      if (existingSub) {
        await unsubscribePush(existingSub.endpoint);
        await existingSub.unsubscribe();
      }
      setIsSubscribed(false);
      return true;
    } catch {
      setError("Could not turn off notifications. Check your connection and try again.");
      return false;
    } finally {
      setIsLoading(false);
    }
  }, []);

  const toggle = useCallback(
    async (nextEnabled: boolean): Promise<boolean> => {
      if (nextEnabled) {
        return enable();
      }
      return disable();
    },
    [disable, enable],
  );

  return {
    isSupported,
    permission,
    isSubscribed,
    isLoading,
    error,
    enable,
    disable,
    toggle,
  };
}
