"use client";

import { BellOutlined } from "@ant-design/icons";
import { Alert, App, Switch } from "antd";
import { usePushSubscription } from "../hooks/usePushSubscription";

export function PushNotificationMenuItem() {
  const { message } = App.useApp();
  const { permission, isSubscribed, isLoading, error, toggle } = usePushSubscription();

  const isDenied = permission === "denied";
  const isUnsupported = permission === "unsupported";

  const handleToggle = async (nextChecked: boolean) => {
    const ok = await toggle(nextChecked);
    if (nextChecked && !ok && typeof window !== "undefined" && "Notification" in window) {
      if (window.Notification.permission === "denied") {
        message.warning("Notifications are blocked in your browser settings.");
      }
    }
  };

  return (
    <div
      className="w-[248px] max-w-full cursor-default space-y-2 py-1"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-2 font-sans text-[14px] font-medium leading-[20px] text-ink">
          <BellOutlined className="text-[16px] text-ink" aria-hidden="true" />
          <span>Notifications</span>
        </span>

        <Switch
          size="small"
          checked={isSubscribed}
          loading={isLoading}
          disabled={isLoading || isDenied || isUnsupported}
          aria-label="Notifications"
          onChange={(checked) => {
            void handleToggle(checked);
          }}
        />
      </div>

      {isDenied ? (
        <Alert
          type="warning"
          showIcon
          message="Notifications are blocked in your browser settings. Allow notifications for this site to turn them on."
          className="!px-2.5 !py-1.5 text-[12px] leading-[18px]"
        />
      ) : isUnsupported ? (
        <p className="m-0 whitespace-normal font-sans text-[12px] leading-[18px] text-muted">
          Push notifications are not supported in this browser.
        </p>
      ) : (
        <p className="m-0 whitespace-normal font-sans text-[12px] leading-[18px] text-muted">
          {isSubscribed
            ? "Browser alerts are on for confirmed bookings and offline chat replies."
            : "Get browser alerts for confirmed bookings and offline chat replies when you grant permission."}
        </p>
      )}

      {error ? (
        <Alert
          type="error"
          showIcon
          message={error}
          className="!px-2.5 !py-1.5 text-[12px] leading-[18px]"
        />
      ) : null}
    </div>
  );
}
