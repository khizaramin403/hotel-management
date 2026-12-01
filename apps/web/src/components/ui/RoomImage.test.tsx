import { render, screen } from "@testing-library/react";
import type { Image } from "@hotel/shared";
import { describe, expect, it } from "vitest";
import { ROOM_IMAGE_CONTEXT_SIZE, resolveRoomImageSize, RoomImage } from "./RoomImage";

const SAMPLE_IMAGE: Image = {
  id: 1,
  key: "rooms/1/suite.jpg",
  isCover: true,
  sortOrder: 0,
  urls: {
    sm: "http://localhost:9000/hotel-images/rooms/1/suite-400.webp",
    md: "http://localhost:9000/hotel-images/rooms/1/suite-800.webp",
    lg: "http://localhost:9000/hotel-images/rooms/1/suite-1600.webp",
  },
};

describe("RoomImage context sizing", () => {
  it("maps card -> sm, detail -> md, and lightbox/hero -> lg", () => {
    expect(ROOM_IMAGE_CONTEXT_SIZE).toEqual({
      card: "sm",
      detail: "md",
      lightbox: "lg",
      hero: "lg",
    });

    expect(resolveRoomImageSize("card")).toBe("sm");
    expect(resolveRoomImageSize("detail")).toBe("md");
    expect(resolveRoomImageSize("lightbox")).toBe("lg");
    expect(resolveRoomImageSize("hero")).toBe("lg");
  });

  it("renders sm for cards, md for detail, and lg for lightbox and hero", () => {
    const { rerender } = render(
      <RoomImage image={SAMPLE_IMAGE} context="card" alt="Card room" width={400} height={300} />,
    );
    expect(screen.getByAltText("Card room").getAttribute("src")).toContain("suite-400.webp");

    rerender(
      <RoomImage image={SAMPLE_IMAGE} context="detail" alt="Detail room" width={800} height={500} />,
    );
    expect(screen.getByAltText("Detail room").getAttribute("src")).toContain("suite-800.webp");

    rerender(
      <RoomImage
        image={SAMPLE_IMAGE}
        context="lightbox"
        alt="Lightbox room"
        width={1600}
        height={1000}
      />,
    );
    expect(screen.getByAltText("Lightbox room").getAttribute("src")).toContain("suite-1600.webp");

    rerender(
      <RoomImage image={SAMPLE_IMAGE} context="hero" alt="Hero room" width={1600} height={900} />,
    );
    expect(screen.getByAltText("Hero room").getAttribute("src")).toContain("suite-1600.webp");
  });
});
