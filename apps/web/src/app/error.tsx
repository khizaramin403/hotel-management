"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import * as Sentry from "@sentry/nextjs";
import { Button } from "antd";
import { ErrorState } from "@/components/ui";

/** Route-level error boundary that reports unexpected runtime errors to Sentry and renders a retryable fallback UI. */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const router = useRouter();

  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <div className="flex min-h-[70vh] items-center justify-center bg-canvas px-4 py-12">
      <ErrorState
        status="500"
        title="Something went wrong"
        description="An unexpected error occurred while loading this page."
        onRetry={reset}
        action={<Button onClick={() => router.push("/")}>Back to home</Button>}
      />
    </div>
  );
}
