import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApiClientError } from "@/lib/api/errors";
import { ErrorState } from "./ErrorState";

describe("ErrorState", () => {
  it("renders 'Could not reach the server.' with 'Try again' for NETWORK_ERROR", () => {
    const onRetry = vi.fn();
    render(
      <ErrorState
        variant="alert"
        title="Could not load rooms"
        description="Check your connection and try again."
        error={
          new ApiClientError({
            status: 0,
            code: "NETWORK_ERROR",
            message: "Network error. Check your connection and try again.",
          })
        }
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText("Could not reach the server.")).toBeTruthy();
    const retryButton = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders 'Could not reach the server.' with 'Try again' for 500 errors", () => {
    const onRetry = vi.fn();
    render(
      <ErrorState
        variant="alert"
        title="Could not load bookings"
        description="Check your connection and try again."
        error={
          new ApiClientError({
            status: 502,
            code: "INTERNAL_ERROR",
            message: "Service unavailable",
          })
        }
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText("Could not reach the server.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
