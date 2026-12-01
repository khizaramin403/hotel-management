import type { ImageUrls } from "@hotel/shared";

const DEFAULT_IMAGE_BASE_URL = "/images";

/** Strips the file extension (preserving directory prefix) to derive variant base key. */
export function stripImageKeyExtension(s3Key: string): string {
  const trimmedKey = s3Key.trim().replace(/^\/+/, "");
  const lastSlash = trimmedKey.lastIndexOf("/");
  const lastDot = trimmedKey.lastIndexOf(".");
  return lastDot > lastSlash ? trimmedKey.slice(0, lastDot) : trimmedKey;
}

/**
 * Builds image variant URLs from an S3 object key and configured base URL.
 * Once `processed` is true, `sm`, `md`, and `lg` point to `-400.webp`, `-800.webp`, and `-1600.webp`.
 * Before processing completes, all three sizes point to the original key.
 */
export function buildImageUrls(
  s3Key: string,
  baseUrl: string = process.env.IMAGE_BASE_URL ?? DEFAULT_IMAGE_BASE_URL,
  processed = false,
): ImageUrls {
  const trimmedKey = s3Key.trim().replace(/^\/+/, "");
  const trimmedBase = baseUrl.trim().replace(/\/+$/, "") || DEFAULT_IMAGE_BASE_URL;

  if (!processed) {
    const url = `${trimmedBase}/${trimmedKey}`;
    return {
      sm: url,
      md: url,
      lg: url,
    };
  }

  const baseKey = stripImageKeyExtension(trimmedKey);
  return {
    sm: `${trimmedBase}/${baseKey}-400.webp`,
    md: `${trimmedBase}/${baseKey}-800.webp`,
    lg: `${trimmedBase}/${baseKey}-1600.webp`,
  };
}
