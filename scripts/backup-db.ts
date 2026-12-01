/**
 * Database backup CLI (`pnpm backup:db`).
 *
 * Prerequisites:
 * - `pg_dump` (from PostgreSQL client tools) MUST be installed and available on `PATH`
 *   (or set `PG_DOCKER_CONTAINER` / keep dev `hotel-management-postgres-1` running for Docker execution).
 *
 * Behavior:
 * - Runs `pg_dump --format=custom --compress=6` against `DATABASE_URL` and writes a timestamped
 *   compressed archive into `./backups` (git-ignored).
 * - Optionally uploads the archive to S3/MinIO when `BACKUP_S3_BUCKET` is configured.
 * - Deletes backup files older than 14 days (configurable via `BACKUP_RETENTION_DAYS`).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  loadDotEnvFile,
  redactDatabaseUrl,
  resolvePgCommand,
  rewriteConnectionUrlForContainer,
  type ResolvedPgCommand,
} from "./lib/dbBackupHelpers";

const DEFAULT_RETENTION_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const BACKUP_FILE_RE = /^hotel-backup-.*\.dump$/i;

export interface BackupS3Config {
  bucket: string;
  prefix: string;
  endpoint?: string;
  region: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

export interface BackupResult {
  filePath: string;
  fileName: string;
  bytes: number;
  uploadedKey: string | null;
  deletedOldBackups: string[];
  mode: ResolvedPgCommand["mode"];
}

/** Builds a filesystem-safe UTC timestamped `.dump` archive filename. */
export function buildBackupFilename(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/:/g, "-").replace(/\.\d{3}Z$/, "Z");
  return `hotel-backup-${stamp}.dump`;
}

/**
 * Resolves optional S3 upload config. Requires explicit `BACKUP_S3_BUCKET`
 * (or `BACKUP_UPLOAD_TO_S3=true` with `S3_BUCKET`) so image-only `S3_BUCKET` env
 * entries do not block local DB backups when MinIO is offline.
 */
export function resolveBackupS3Config(
  env: NodeJS.ProcessEnv = process.env,
): BackupS3Config | null {
  const explicitBucket = env.BACKUP_S3_BUCKET?.trim();
  const uploadFlag = env.BACKUP_UPLOAD_TO_S3?.trim().toLowerCase() === "true";
  const bucket = explicitBucket || (uploadFlag ? env.S3_BUCKET?.trim() : undefined);

  if (!bucket) {
    return null;
  }

  const rawPrefix = (env.BACKUP_S3_PREFIX?.trim() || "db-backups/").replace(/^\/+/, "");
  const prefix = rawPrefix.endsWith("/") || rawPrefix === "" ? rawPrefix : `${rawPrefix}/`;

  return {
    bucket,
    prefix,
    endpoint: env.BACKUP_S3_ENDPOINT?.trim() || env.S3_ENDPOINT?.trim() || undefined,
    region: env.BACKUP_S3_REGION?.trim() || env.S3_REGION?.trim() || "us-east-1",
    accessKeyId: env.BACKUP_S3_ACCESS_KEY?.trim() || env.S3_ACCESS_KEY?.trim() || undefined,
    secretAccessKey:
      env.BACKUP_S3_SECRET_KEY?.trim() || env.S3_SECRET_KEY?.trim() || undefined,
  };
}

/** Removes `.dump` backup files older than `retentionDays` from `backupDir`. */
export function pruneOldBackups(
  backupDir: string,
  retentionDays: number = DEFAULT_RETENTION_DAYS,
  nowMs: number = Date.now(),
): string[] {
  if (!fs.existsSync(backupDir)) {
    return [];
  }

  const cutoffMs = nowMs - Math.max(1, retentionDays) * MS_PER_DAY;
  const deleted: string[] = [];

  for (const entry of fs.readdirSync(backupDir, { withFileTypes: true })) {
    if (!entry.isFile() || !BACKUP_FILE_RE.test(entry.name)) {
      continue;
    }

    const fullPath = path.join(backupDir, entry.name);
    const stats = fs.statSync(fullPath);
    if (stats.mtimeMs < cutoffMs) {
      fs.unlinkSync(fullPath);
      deleted.push(entry.name);
    }
  }

  return deleted;
}

async function runPgDumpToFile(
  resolved: ResolvedPgCommand,
  databaseUrl: string,
  outputPath: string,
): Promise<void> {
  const effectiveUrl =
    resolved.mode === "docker" ? rewriteConnectionUrlForContainer(databaseUrl) : databaseUrl;
  const dumpArgs = [
    "--format=custom",
    "--compress=6",
    "--no-owner",
    "--no-privileges",
    `--dbname=${effectiveUrl}`,
  ];

  const command = resolved.mode === "docker" ? "docker" : resolved.bin;
  const args =
    resolved.mode === "docker" ? ["exec", resolved.container, resolved.bin, ...dumpArgs] : dumpArgs;

  const tmpPath = `${outputPath}.tmp`;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  await new Promise<void>((resolve, reject) => {
    const outStream = fs.createWriteStream(tmpPath);
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      outStream.destroy();
      fs.rmSync(tmpPath, { force: true });
      reject(err);
    };

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      fail(new Error(`Failed to start pg_dump (${command}): ${err.message}`));
    });

    outStream.on("error", (err) => {
      child.kill();
      fail(new Error(`Failed writing backup file ${outputPath}: ${err.message}`));
    });

    child.stdout.pipe(outStream);

    const finishPromise = new Promise<void>((resOut) => {
      outStream.on("finish", () => resOut());
    });

    child.on("close", (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        fail(new Error(`pg_dump exited with code ${code ?? "null"}: ${stderr || "unknown error"}`));
        return;
      }
      void finishPromise.then(() => {
        if (!settled) {
          settled = true;
          fs.renameSync(tmpPath, outputPath);
          resolve();
        }
      });
    });
  });
}

function isMissingBucketError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    err.name === "NotFound" ||
    err.name === "NoSuchBucket" ||
    err.$metadata?.httpStatusCode === 404
  );
}

async function uploadBackupToS3(
  filePath: string,
  fileName: string,
  config: BackupS3Config,
): Promise<string> {
  const client = new S3Client({
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {}),
    ...(config.accessKeyId && config.secretAccessKey
      ? {
          credentials: {
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey,
          },
        }
      : {}),
  });

  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
  } catch (error: unknown) {
    if (isMissingBucketError(error)) {
      await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
    } else {
      throw error;
    }
  }

  const key = `${config.prefix}${fileName}`;
  await client.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: fs.createReadStream(filePath),
      ContentType: "application/octet-stream",
    }),
  );

  return key;
}

/** Runs a full PostgreSQL backup, optional S3 upload, and 14-day local retention cleanup. */
export async function runBackup(options: {
  databaseUrl?: string;
  backupDir?: string;
  retentionDays?: number;
  containerName?: string;
  preferDocker?: boolean;
  s3Config?: BackupS3Config | null;
} = {}): Promise<BackupResult> {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to run database backup");
  }

  const backupDir = path.resolve(
    options.backupDir ?? process.env.BACKUP_DIR?.trim() ?? "./backups",
  );
  const retentionDays =
    options.retentionDays ??
    (Number(process.env.BACKUP_RETENTION_DAYS) || DEFAULT_RETENTION_DAYS);

  const resolved = resolvePgCommand("pg_dump", {
    containerName: options.containerName,
    preferDocker: options.preferDocker,
  });

  const fileName = buildBackupFilename();
  const filePath = path.join(backupDir, fileName);

  console.log(
    `[backup:db] Dumping ${redactDatabaseUrl(databaseUrl)} via ${resolved.mode} (${resolved.bin}) -> ${filePath}`,
  );
  await runPgDumpToFile(resolved, databaseUrl, filePath);

  const bytes = fs.statSync(filePath).size;
  if (bytes === 0) {
    fs.rmSync(filePath, { force: true });
    throw new Error(`Backup archive ${filePath} is empty`);
  }

  const s3Config = options.s3Config !== undefined ? options.s3Config : resolveBackupS3Config();
  let uploadedKey: string | null = null;
  if (s3Config) {
    uploadedKey = await uploadBackupToS3(filePath, fileName, s3Config);
    console.log(`[backup:db] Uploaded archive to s3://${s3Config.bucket}/${uploadedKey}`);
  }

  const deletedOldBackups = pruneOldBackups(backupDir, retentionDays);
  if (deletedOldBackups.length > 0) {
    console.log(
      `[backup:db] Pruned ${deletedOldBackups.length} backup(s) older than ${retentionDays} days`,
    );
  }

  return {
    filePath,
    fileName,
    bytes,
    uploadedKey,
    deletedOldBackups,
    mode: resolved.mode,
  };
}

async function main(): Promise<void> {
  loadDotEnvFile();
  const preferDocker = process.argv.includes("--docker");
  const result = await runBackup({ preferDocker });
  console.log(
    `[backup:db] Completed: ${result.fileName} (${result.bytes} bytes, deleted old: ${result.deletedOldBackups.length})`,
  );
}

const isDirectEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[backup:db] Failed: ${message}`);
    process.exit(1);
  });
}
