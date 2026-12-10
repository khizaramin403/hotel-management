"use client";

import type { ReactNode } from "react";
import { Alert, Button, Result } from "antd";
import { isServerOrNetworkError } from "@/lib/api/errors";

export interface ErrorStateProps {
  title: string;
  description?: string;
  error?: unknown;
  onRetry?: () => void;
  retryLabel?: string;
  action?: ReactNode;
  variant?: "result" | "alert";
  status?: "error" | "403" | "404" | "500";
  className?: string;
}

/** Renders user-facing error states as either a full Result panel or an inline Alert banner with optional retry. */
export function ErrorState({
  title,
  description,
  error,
  onRetry,
  retryLabel = "Try again",
  action,
  variant = "result",
  status = "error",
  className = "",
}: ErrorStateProps) {
  if (variant === "alert") {
    const resolvedTitle =
      error !== undefined && isServerOrNetworkError(error) ? "Could not reach the server." : title;
    const alertAction =
      onRetry || action ? (
        <div className="flex flex-wrap items-center gap-2">
          {onRetry ? (
            <Button size="small" onClick={onRetry}>
              {retryLabel}
            </Button>
          ) : null}
          {action}
        </div>
      ) : undefined;

    return (
      <div className={className}>
        <Alert
          type="error"
          showIcon
          message={resolvedTitle}
          description={description}
          action={alertAction}
        />
      </div>
    );
  }

  const extra =
    onRetry || action ? (
      <div className="flex flex-col-reverse items-stretch justify-center gap-3 sm:flex-row sm:items-center">
        {action}
        {onRetry ? (
          <Button type="primary" onClick={onRetry}>
            {retryLabel}
          </Button>
        ) : null}
      </div>
    ) : undefined;

  return (
    <div className={className}>
      <Result status={status} title={title} subTitle={description} extra={extra} />
    </div>
  );
}
