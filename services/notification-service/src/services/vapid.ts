import fs from "node:fs";
import path from "node:path";
import webPush from "web-push";

const DEFAULT_VAPID_SUBJECT = "mailto:noreply@hotel.local";

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

export interface GenerateVapidOptions {
  envPath?: string;
  subject?: string;
  generateKeys?: () => VapidKeyPair;
}

export interface GenerateVapidResult {
  envPath: string;
}

/** Walks up from `startDir` to locate an existing workspace `.env` or repo root `.env` target. */
export function resolveTargetEnvPath(startDir: string = process.cwd()): string {
  let current = path.resolve(startDir);
  let fallbackRoot: string | null = null;

  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, ".env");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    if (fallbackRoot === null && fs.existsSync(path.join(current, "pnpm-workspace.yaml"))) {
      fallbackRoot = candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return fallbackRoot ?? path.join(path.resolve(startDir), ".env");
}

function upsertEnvContent(
  existingContent: string,
  updates: Record<string, string>,
  onlyIfMissing: ReadonlySet<string>,
): string {
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
  const remaining = new Map<string, string>(Object.entries(updates));

  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      return line;
    }

    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      return line;
    }

    const key = trimmed.slice(0, eqIndex).trim();
    if (!remaining.has(key)) {
      return line;
    }

    const nextValue = remaining.get(key) ?? "";
    remaining.delete(key);

    if (onlyIfMissing.has(key)) {
      const currentValue = trimmed.slice(eqIndex + 1).trim();
      if (currentValue.length > 0) {
        return line;
      }
    }

    return `${key}=${nextValue}`;
  });

  if (remaining.size > 0) {
    while (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") {
      nextLines.pop();
    }
    for (const [key, value] of remaining.entries()) {
      nextLines.push(`${key}=${value}`);
    }
  }

  const joined = nextLines.join(eol);
  return joined.endsWith(eol) ? joined : `${joined}${eol}`;
}

/**
 * Generates a VAPID key pair and writes `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`
 * into the target `.env` file without returning or printing secret key values.
 */
export function generateAndWriteVapidKeys(
  options: GenerateVapidOptions = {},
): GenerateVapidResult {
  const envPath = options.envPath ?? resolveTargetEnvPath();
  const keys = (options.generateKeys ?? (() => webPush.generateVAPIDKeys()))();
  const subject = options.subject ?? DEFAULT_VAPID_SUBJECT;

  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const updated = upsertEnvContent(
    existing,
    {
      VAPID_PUBLIC_KEY: keys.publicKey,
      VAPID_PRIVATE_KEY: keys.privateKey,
      VAPID_SUBJECT: subject,
    },
    new Set(["VAPID_SUBJECT"]),
  );

  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, updated, { encoding: "utf8", mode: 0o600 });

  return { envPath };
}
