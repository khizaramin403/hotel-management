import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { HomeContactSection } from "./HomeContactSection";
import { HomeFacilitiesSection } from "./HomeFacilitiesSection";

describe("HomeFacilitiesSection and HomeContactSection", () => {
  it("renders the #facilities section with hotel facility cards", () => {
    const { container } = render(<HomeFacilitiesSection />);

    const section = container.querySelector("#facilities");
    expect(section).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Facilities" })).toBeDefined();
    expect(screen.getByText("High-speed Wi-Fi")).toBeDefined();
    expect(screen.getByText("24/7 reception")).toBeDefined();
  });

  it("renders the #contact section with reception details and guest chat link", () => {
    const { container } = render(<HomeContactSection />);

    const section = container.querySelector("#contact");
    expect(section).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Contact" })).toBeDefined();
    expect(screen.getByRole("link", { name: "+92 51 555 0140" }).getAttribute("href")).toBe(
      "tel:+92515550140",
    );
    expect(
      screen.getByRole("link", { name: "reception@grandhotel.example" }).getAttribute("href"),
    ).toBe("mailto:reception@grandhotel.example");
    expect(screen.getByRole("link", { name: "Chat with reception" }).getAttribute("href")).toBe(
      "/chat",
    );
  });
});
