import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatusTag } from "./StatusTag";

describe("StatusTag", () => {
  it("renders hotel-status-tag and semantic token classes for booking statuses", () => {
    const { container } = render(<StatusTag status="confirmed" kind="booking" />);
    const tag = container.querySelector(".hotel-status-tag");
    expect(tag).not.toBeNull();
    expect(tag?.className).toContain("bg-success-bg");
    expect(tag?.className).toContain("text-success-text");
    expect(screen.getByText("Confirmed")).toBeDefined();
  });
});
