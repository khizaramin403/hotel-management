import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";

export type PgToolName = "pg_dump" | "pg_restore";

export type ResolvedPgCommand =
  | { mode: "host"; bin: PgToolName }
  | { mode: "docker"; container: string; bin: PgToolName };

export interface RowCountDiff {
  table: string;
  source: number | null;
  target: number | null;
}

const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Loads `.env` key/value pairs into `process.env` without overwriting existing entries. */
export function loadDotEnvFile(envPath: string = path.resolve(process.cwd(), ".env")): void {
  if (!fs.existsSync(envPath)) {
    return;
  }

  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/** Validates a PostgreSQL database, schema, or table identifier before double-quoting in SQL. */
export function assertSafeIdentifier(identifier: string, kind: string): string {
  if (!SAFE_IDENTIFIER_RE.test(identifier)) {
    throw new Error(`Unsafe PostgreSQL ${kind} identifier: ${identifier}`);
  }
  return identifier;
}

/** Masks password credentials in a Postgres connection URI before logging. */
export function redactDatabaseUrl(databaseUrl: string): string {
  const parsed = new URL(databaseUrl);
  if (parsed.password) {
    parsed.password = "***";
  }
  return parsed.toString();
}

/** Replaces the database name in a PostgreSQL connection URL cleanly. */
export function withDatabaseName(databaseUrl: string, databaseName: string): string {
  const safeDbName = assertSafeIdentifier(databaseName, "database");
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${safeDbName}`;
  return parsed.toString();
}

/** Extracts and validates the database name from a PostgreSQL connection URL. */
export function getDatabaseName(databaseUrl: string): string {
  const parsed = new URL(databaseUrl);
  const dbName = parsed.pathname.replace(/^\/+/, "");
  if (!dbName) {
    throw new Error("DATABASE_URL must include a database name");
  }
  return assertSafeIdentifier(dbName, "database");
}

/**
 * Rewrites `localhost` / `127.0.0.1` inside a Postgres URI so `pg_dump` or
 * `pg_restore` executing inside the Postgres Docker container connects to port 5432 inside it.
 */
export function rewriteConnectionUrlForContainer(databaseUrl: string): string {
  const parsed = new URL(databaseUrl);
  if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
    parsed.hostname = "127.0.0.1";
    parsed.port = "5432";
  }
  return parsed.toString();
}

/**
 * Resolves `pg_dump` or `pg_restore` from host PATH first, or falls back to a running
 * Postgres Docker container if configured (`PG_DOCKER_CONTAINER`) or present in dev compose.
 */
export function resolvePgCommand(
  tool: PgToolName,
  options: { containerName?: string; preferDocker?: boolean } = {},
): ResolvedPgCommand {
  const explicitContainer = options.containerName ?? process.env.PG_DOCKER_CONTAINER?.trim();
  const useDockerFirst = options.preferDocker || Boolean(explicitContainer);

  if (!useDockerFirst) {
    const hostProbe = spawnSync(tool, ["--version"], { stdio: "ignore" });
    if (!hostProbe.error && hostProbe.status === 0) {
      return { mode: "host", bin: tool };
    }
  }

  const candidateContainer = explicitContainer || "hotel-management-postgres-1";
  const dockerProbe = spawnSync(
    "docker",
    ["inspect", "-f", "{{.State.Running}}", candidateContainer],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  if (!dockerProbe.error && dockerProbe.status === 0 && dockerProbe.stdout.trim() === "true") {
    return { mode: "docker", container: candidateContainer, bin: tool };
  }

  throw new Error(
    `PostgreSQL client binary '${tool}' is required and must be installed on PATH (or run Postgres container '${candidateContainer}' / set PG_DOCKER_CONTAINER).`,
  );
}

/**
 * Ensures the target database exists (optionally dropping and recreating it first for clean scratch restores).
 */
export async function prepareTargetDatabase(
  targetUrl: string,
  options: { recreate?: boolean } = {},
): Promise<void> {
  const targetDb = getDatabaseName(targetUrl);
  const adminUrl = withDatabaseName(targetUrl, "postgres");
  const pool = new Pool({ connectionString: adminUrl, max: 1 });

  try {
    if (options.recreate) {
      await pool.query(
        `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [targetDb],
      );
      await pool.query(`DROP DATABASE IF EXISTS "${targetDb}"`);
    }

    const exists = await pool.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname = $1",
      [targetDb],
    );

    if (exists.rowCount === 0) {
      await pool.query(`CREATE DATABASE "${targetDb}"`);
    }
  } finally {
    await pool.end();
  }
}

/**
 * Queries exact row counts across every base table in non-system schemas (`schema.table` -> count).
 */
export async function querySchemaTableRowCounts(
  databaseUrl: string,
): Promise<Record<string, number>> {
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });

  try {
    const tablesResult = await pool.query<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name
       FROM information_schema.tables
       WHERE table_type = 'BASE TABLE'
         AND table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY table_schema, table_name`,
    );

    const counts: Record<string, number> = {};
    for (const row of tablesResult.rows) {
      const schema = assertSafeIdentifier(row.table_schema, "schema");
      const table = assertSafeIdentifier(row.table_name, "table");
      const countRes = await pool.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM "${schema}"."${table}"`,
      );
      counts[`${schema}.${table}`] = countRes.rows[0]?.count ?? 0;
    }

    return counts;
  } finally {
    await pool.end();
  }
}

/** Compares source and target table row counts and returns any table mismatches. */
export function compareRowCounts(
  source: Record<string, number>,
  target: Record<string, number>,
): { matches: boolean; diffs: RowCountDiff[]; totalTables: number } {
  const allTables = Array.from(
    new Set([...Object.keys(source), ...Object.keys(target)]),
  ).sort();

  const diffs: RowCountDiff[] = [];
  for (const table of allTables) {
    const sourceCount = source[table] ?? null;
    const targetCount = target[table] ?? null;
    if (sourceCount !== targetCount) {
      diffs.push({ table, source: sourceCount, target: targetCount });
    }
  }

  return {
    matches: diffs.length === 0,
    diffs,
    totalTables: allTables.length,
  };
}
