"use client";

import { useState } from "react";
import Image from "next/image";
import type { Image as RoomImageModel, ImageUrls } from "@hotel/shared";
import { PictureOutlined } from "@ant-design/icons";
import { buildImageUrl, getRoomImageSrc, IMAGE_BLUR_DATA_URL } from "@/lib/images";

export type RoomImageContext = "card" | "detail" | "lightbox" | "hero";

export const ROOM_IMAGE_CONTEXT_SIZE: Record<RoomImageContext, keyof ImageUrls> = {
  card: "sm",
  detail: "md",
  lightbox: "lg",
  hero: "lg",
};

export function resolveRoomImageSize(
  context?: RoomImageContext,
  size?: keyof ImageUrls,
): keyof ImageUrls {
  if (size) {
    return size;
  }
  if (context) {
    return ROOM_IMAGE_CONTEXT_SIZE[context];
  }
  return "sm";
}

export interface RoomImageProps {
  src?: string | null;
  image?: Pick<RoomImageModel, "key" | "urls"> | null;
  context?: RoomImageContext;
  size?: keyof ImageUrls;
  alt: string;
  width: number;
  height: number;
  sizes?: string;
  preload?: boolean;
  priority?: boolean;
  className?: string;
}

export function RoomImage({
  src,
  image,
  context,
  size,
  alt,
  width,
  height,
  sizes,
  preload,
  priority,
  className = "",
}: RoomImageProps) {
  const targetSize = resolveRoomImageSize(context, size);
  const resolvedSrc = src !== undefined ? buildImageUrl(src) : getRoomImageSrc(image, targetSize);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const hasFailed = resolvedSrc === null || failedSrc === resolvedSrc;

  if (hasFailed) {
    return (
      <div
        role="img"
        aria-label={alt}
        style={{ width, height, maxWidth: "100%" }}
        className={`flex items-center justify-center overflow-hidden bg-neutral-100 text-muted ${className}`.trim()}
      >
        <PictureOutlined className="text-[28px]" aria-hidden="true" />
      </div>
    );
  }

  const isExternalUrl = /^https?:\/\//i.test(resolvedSrc);

  return (
    <Image
      src={resolvedSrc}
      alt={alt}
      width={width}
      height={height}
      sizes={sizes}
      preload={preload ?? priority}
      unoptimized={isExternalUrl}
      placeholder="blur"
      blurDataURL={IMAGE_BLUR_DATA_URL}
      onError={() => setFailedSrc(resolvedSrc)}
      className={`block bg-neutral-100 object-cover ${className}`.trim()}
    />
  );
}
