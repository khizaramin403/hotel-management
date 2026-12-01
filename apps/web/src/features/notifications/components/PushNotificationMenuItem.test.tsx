import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntdProvider } from "@/providers/AntdProvider";
import { PushNotificationMenuItem } from "./PushNotificationMenuItem";

const mockGetPushPublicKey = vi.fn();
const mockSubscribePush = vi.fn();
const mockUnsubscribePush = vi.fn();

vi.mock("@/lib/api/endpoints/notifications", () => ({
  getPushPublicKey: () => mockGetPushPublicKey(),
  subscribePush: (payload: unknown) => mockSubscribePush(payload),
  unsubscribePush: (endpoint: string) => mockUnsubscribePush(endpoint),
}));

const TEST_VAPID_PUBLIC_KEY =
  "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8";

interface MockPushEnvOptions {
  permission?: NotificationPermission;
  existingSubscription?: PushSubscription | null;
  requestPermissionResult?: NotificationPermission;
}

function setupPushBrowserMocks(options: MockPushEnvOptions = {}) {
  let currentPermission: NotificationPermission = options.permission ?? "default";
  let currentSub: PushSubscription | null = options.existingSubscription ?? null;

  const unsubscribeMock = vi.fn(async () => {
    currentSub = null;
    return true;
  });

  const newSub = {
    endpoint: "https://push.example.com/sub-1",
    toJSON: () => ({
      endpoint: "https://push.example.com/sub-1",
      keys: {
        p256dh: "mock-p256dh-key",
        auth: "mock-auth-key",
      },
    }),
    getKey: () => null,
    unsubscribe: unsubscribeMock,
  } as unknown as PushSubscription;

  const subscribeMock = vi.fn(async () => {
    currentSub = newSub;
    return newSub;
  });

  const getSubscriptionMock = vi.fn(async () => currentSub);

  const registration = {
    pushManager: {
      getSubscription: getSubscriptionMock,
      subscribe: subscribeMock,
    },
  } as unknown as ServiceWorkerRegistration;

  const registerMock = vi.fn(async () => registration);
  const getRegistrationMock = vi.fn(async () => registration);

  const requestPermissionMock = vi.fn(async () => {
    currentPermission = options.requestPermissionResult ?? "granted";
    return currentPermission;
  });

  Object.defineProperty(window, "Notification", {
    configurable: true,
    value: {
      get permission() {
        return currentPermission;
      },
      requestPermission: requestPermissionMock,
    },
  });

  Object.defineProperty(window, "PushManager", {
    configurable: true,
    value: function PushManager() {},
  });

  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register: registerMock,
      getRegistration: getRegistrationMock,
    },
  });

  return {
    registerMock,
    subscribeMock,
    unsubscribeMock,
    requestPermissionMock,
  };
}

describe("PushNotificationMenuItem & usePushSubscription", () => {
  const originalNotification = window.Notification;
  const originalPushManager = (window as { PushManager?: unknown }).PushManager;
  const originalServiceWorker = navigator.serviceWorker;

  beforeEach(() => {
    mockGetPushPublicKey.mockReset().mockResolvedValue(TEST_VAPID_PUBLIC_KEY);
    mockSubscribePush.mockReset().mockResolvedValue(undefined);
    mockUnsubscribePush.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: originalNotification,
    });
    Object.defineProperty(window, "PushManager", {
      configurable: true,
      value: originalPushManager,
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: originalServiceWorker,
    });
  });

  it("explains permission, subscribes on toggle ON, and unsubscribes on toggle OFF", async () => {
    const mocks = setupPushBrowserMocks({ permission: "default", requestPermissionResult: "granted" });

    render(
      <AntdProvider>
        <PushNotificationMenuItem />
      </AntdProvider>,
    );

    expect(screen.getByText("Notifications")).toBeDefined();
    expect(
      screen.getByText(
        "Get browser alerts for confirmed bookings and offline chat replies when you grant permission.",
      ),
    ).toBeDefined();

    const toggle = screen.getByRole("switch", { name: "Notifications" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mocks.requestPermissionMock).toHaveBeenCalledTimes(1);
      expect(mockGetPushPublicKey).toHaveBeenCalledTimes(1);
      expect(mocks.registerMock).toHaveBeenCalledWith("/sw.js");
      expect(mocks.subscribeMock).toHaveBeenCalledTimes(1);
      expect(mockSubscribePush).toHaveBeenCalledWith({
        endpoint: "https://push.example.com/sub-1",
        keys: { p256dh: "mock-p256dh-key", auth: "mock-auth-key" },
      });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });

    expect(
      screen.getByText("Browser alerts are on for confirmed bookings and offline chat replies."),
    ).toBeDefined();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mockUnsubscribePush).toHaveBeenCalledWith("https://push.example.com/sub-1");
      expect(mocks.unsubscribeMock).toHaveBeenCalledTimes(1);
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });
  });

  it("handles denied permission state by disabling the switch and explaining how to re-enable", async () => {
    setupPushBrowserMocks({ permission: "denied" });

    render(
      <AntdProvider>
        <PushNotificationMenuItem />
      </AntdProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          "Notifications are blocked in your browser settings. Allow notifications for this site to turn them on.",
        ),
      ).toBeDefined();
    });

    const toggle = screen.getByRole("switch", { name: "Notifications" }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
  });

  it("transitions to denied Alert cleanly if user rejects browser prompt", async () => {
    const mocks = setupPushBrowserMocks({ permission: "default", requestPermissionResult: "denied" });

    render(
      <AntdProvider>
        <PushNotificationMenuItem />
      </AntdProvider>,
    );

    const toggle = screen.getByRole("switch", { name: "Notifications" });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mocks.requestPermissionMock).toHaveBeenCalledTimes(1);
      expect(
        screen.getByText(
          "Notifications are blocked in your browser settings. Allow notifications for this site to turn them on.",
        ),
      ).toBeDefined();
    });

    expect(mockSubscribePush).not.toHaveBeenCalled();
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
  });
});
