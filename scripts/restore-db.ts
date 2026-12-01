/**
 * Database restore CLI (`pnpm restore:db`).
 *
 * Prerequisites:
 * - `pg_restore` (from PostgreSQL client tools) MUST be installed and available on `PATH`
 *   (or set `PG_DOCKER_CONTAINER` / keep dev `hotel-management-postgres-1` running for Docker execution).
 *
 * Usage:
 * - `pnpm restore:db -- --file ./backups/<archive>.dump --target <target-db-url> [--verify-from <source-db-url>] [--create-target] [--recreate-target]`
 * - Or target a scratch database by name:
 *   `pnpm restore:db -- --file ./backups/<archive>.dump --target-db hotel_restore_scratch --recreate-target --verify`
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  compareRowCounts,
  loadDotEnvFile,
  prepareTargetDatabase,
  querySchemaTableRowCounts,
  redactDatabaseUrl,
  resolvePgCommand,
  rewriteConnectionUrlForContainer,
  withDatabaseName,
  type ResolvedPgCommand,
  type RowCountDiff,
} from "./lib/dbBackupHelpers";

export interface RestoreCliArgs {
  filePath: string;
  targetUrl?: string;
  targetDbName?: string;
  verifyFromUrl?: string;
  verifyPrimary: boolean;
  createTarget: boolean;
  recreateTarget: boolean;
  force: boolean;
  preferDocker: boolean;
}

export interface RestoreResult {
  filePath: string;
  targetUrl: string;
  mode: ResolvedPgCommand["mode"];
  verified: boolean;
  totalTables: number;
  rowCountDiffs: RowCountDiff[];
  targetRowCounts?: Record<string, number>;
}

/** Parses CLI flags for `scripts/restore-db.ts`. */
export function parseRestoreArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): RestoreCliArgs {
  let filePath = env.RESTORE_FILE?.trim() || "";
  let targetUrl = env.RESTORE_TARGET_DATABASE_URL?.trim() || undefined;
  let targetDbName: string | undefined;
  let verifyFromUrl: string | undefined;
  let verifyPrimary = false;
  let createTarget = false;
  let recreateTarget = false;
  let force = false;
  let preferDocker = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--file" && argv[i + 1]) {
      filePath = argv[++i]!;
    } else if (arg.startsWith("--file=")) {
      filePath = arg.slice("--file=".length);
    } else if (arg === "--target" && argv[i + 1]) {
      targetUrl = argv[++i]!;
    } else if (arg.startsWith("--target=")) {
      targetUrl = arg.slice("--target=".length);
    } else if (arg === "--target-db" && argv[i + 1]) {
      targetDbName = argv[++i]!;
    } else if (arg.startsWith("--target-db=")) {
      targetDbName = arg.slice("--target-db=".length);
    } else if (arg === "--verify-from" && argv[i + 1]) {
      verifyFromUrl = argv[++i]!;
    } else if (arg.startsWith("--verify-from=")) {
      verifyFromUrl = arg.slice("--verify-from=".length);
    } else if (arg === "--verify") {
      verifyPrimary = true;
    } else if (arg === "--create-target") {
      createTarget = true;
    } else if (arg === "--recreate-target") {
      createTarget = true;
      recreateTarget = true;
    } else if (arg === "--yes" || arg === "--force") {
      force = true;
    } else if (arg === "--docker") {
      preferDocker = true;
    } else if (!arg.startsWith("-") && !filePath) {
      filePath = arg;
    }
  }

  return {
    filePath,
    targetUrl,
    targetDbName,
    verifyFromUrl,
    verifyPrimary,
    createTarget,
    recreateTarget,
    force,
    preferDocker,
  };
}

/** Picks the newest `.dump` archive in `backupDir` when `--file` is omitted. */
export function findLatestBackupFile(backupDir: string): string | null {
  if (!fs.existsSync(backupDir)) {
    return null;
  }

  const candidates = fs
    .readdirSync(backupDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".dump"))
    .map((entry) => {
      const fullPath = path.join(backupDir, entry.name);
      return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  return candidates[0]?.fullPath ?? null;
}

async function runPgRestoreFromFile(
  resolved: ResolvedPgCommand,
  targetUrl: string,
  filePath: string,
): Promise<void> {
  const effectiveUrl =
    resolved.mode === "docker" ? rewriteConnectionUrlForContainer(targetUrl) : targetUrl;
  const restoreArgs = [
    "--no-owner",
    "--no-privileges",
    "--clean",
    "--if-exists",
    `--dbname=${effectiveUrl}`,
  ];

  const command = resolved.mode === "docker" ? "docker" : resolved.bin;
  const args =
    resolved.mode === "docker"
      ? ["exec", "-i", resolved.container, resolved.bin, ...restoreArgs]
      : restoreArgs;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    const inStream = fs.createReadStream(filePath);
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      inStream.destroy();
      reject(err);
    };

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      fail(new Error(`Failed to start pg_restore (${command}): ${err.message}`));
    });

    inStream.on("error", (err) => {
      child.kill();
      fail(new Error(`Failed reading backup file ${filePath}: ${err.message}`));
    });

    child.stdin.on("error", () => {
      // Child process exit handler reports the underlying restore status.
    });

    inStream.pipe(child.stdin);

    child.on("close", (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        fail(
          new Error(`pg_restore exited with code ${code ?? "null"}: ${stderr || "unknown error"}`),
        );
        return;
      }
      if (!settled) {
        settled = true;
        resolve();
      }
    });
  });
}

/** Restores a backup archive into `targetUrl` and optionally compares row counts against `verifyFromUrl`. */
export async function runRestore(options: {
  filePath: string;
  targetUrl: string;
  primaryUrl?: string;
  verifyFromUrl?: string;
  createTarget?: boolean;
  recreateTarget?: boolean;
  force?: boolean;
  containerName?: string;
  preferDocker?: boolean;
}): Promise<RestoreResult> {
  const resolvedFile = path.resolve(options.filePath);
  if (!fs.existsSync(resolvedFile)) {
    throw new Error(`Backup file not found: ${resolvedFile}`);
  }
  if (fs.statSync(resolvedFile).size === 0) {
    throw new Error(`Backup file is empty: ${resolvedFile}`);
  }

  if (options.primaryUrl && options.targetUrl === options.primaryUrl && !options.force) {
    throw new Error(
      "Refusing to overwrite primary DATABASE_URL without --yes/--force. Use --target or --target-db for scratch restores.",
    );
  }

  if (options.createTarget || options.recreateTarget) {
    await prepareTargetDatabase(options.targetUrl, { recreate: options.recreateTarget });
  }

  const resolved = resolvePgCommand("pg_restore", {
    containerName: options.containerName,
    preferDocker: options.preferDocker,
  });

  console.log(
    `[restore:db] Restoring ${resolvedFile} -> ${redactDatabaseUrl(options.targetUrl)} via ${resolved.mode} (${resolved.bin})`,
  );
  await runPgRestoreFromFile(resolved, options.targetUrl, resolvedFile);

  if (!options.verifyFromUrl) {
    return {
      filePath: resolvedFile,
      targetUrl: options.targetUrl,
      mode: resolved.mode,
      verified: false,
      totalTables: 0,
      rowCountDiffs: [],
    };
  }

  const [sourceCounts, targetCounts] = await Promise.all([
    querySchemaTableRowCounts(options.verifyFromUrl),
    querySchemaTableRowCounts(options.targetUrl),
  ]);
  const comparison = compareRowCounts(sourceCounts, targetCounts);

  if (!comparison.matches) {
    const summary = comparison.diffs
      .map((diff) => `${diff.table}: source=${diff.source ?? "missing"} target=${diff.target ?? "missing"}`)
      .join(", ");
    throw new Error(`Row count mismatch after restore (${summary})`);
  }

  console.log(
    `[restore:db] Verified identical row counts across ${comparison.totalTables} table(s).`,
  );

  return {
    filePath: resolvedFile,
    targetUrl: options.targetUrl,
    mode: resolved.mode,
    verified: true,
    totalTables: comparison.totalTables,
    rowCountDiffs: comparison.diffs,
    targetRowCounts: targetCounts,
  };
}

async function main(): Promise<void> {
  loadDotEnvFile();
  const parsed = parseRestoreArgs(process.argv.slice(2));
  const primaryUrl = process.env.DATABASE_URL?.trim();

  const backupDir = path.resolve(process.env.BACKUP_DIR?.trim() || "./backups");
  const filePath = parsed.filePath || findLatestBackupFile(backupDir) || "";
  if (!filePath) {
    throw new Error(
      `No backup file specified (--file <path>) and no .dump files found in ${backupDir}`,
    );
  }

  let targetUrl = parsed.targetUrl;
  if (!targetUrl && parsed.targetDbName) {
    if (!primaryUrl) {
      throw new Error("DATABASE_URL is required when deriving target database from --target-db");
    }
    targetUrl = withDatabaseName(primaryUrl, parsed.targetDbName);
  }
  if (!targetUrl) {
    throw new Error(
      "Target database is required: pass --target <url> or --target-db <name>",
    );
  }

  const verifyFromUrl =
    parsed.verifyFromUrl ?? (parsed.verifyPrimary && primaryUrl ? primaryUrl : undefined);

  const result = await runRestore({
    filePath,
    targetUrl,
    primaryUrl,
    verifyFromUrl,
    createTarget: parsed.createTarget,
    recreateTarget: parsed.recreateTarget,
    force: parsed.force,
    preferDocker: parsed.preferDocker,
  });

  if (result.verified && result.targetRowCounts) {
    for (const [table, count] of Object.entries(result.targetRowCounts)) {
      console.log(`  - ${table}: ${count} row(s)`);
    }
  }
}

const isDirectEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[restore:db] Failed: ${message}`);
    process.exit(1);
  });
}
