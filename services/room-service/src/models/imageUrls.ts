import type { ImageUrls } from "@hotel/shared";

const DEFAULT_IMAGE_BASE_URL = "/images";

/** Builds image variant URLs from an S3 object key and configured base URL. */
export function buildImageUrls(
  s3Key: string,
  baseUrl: string = process.env.IMAGE_BASE_URL ?? DEFAULT_IMAGE_BASE_URL,
): ImageUrls {
  const trimmedKey = s3Key.trim().replace(/^\/+/, "");
  const trimmedBase = baseUrl.trim().replace(/\/+$/, "") || DEFAULT_IMAGE_BASE_URL;
  const url = `${trimmedBase}/${trimmedKey}`;
  return {
    sm: url,
    md: url,
    lg: url,
  };
}
