import fs from "node:fs";
import path from "node:path";
import argon2 from "argon2";
import { Pool } from "pg";

interface SeedUser {
  name: string;
  email: string;
  password: string;
  role: "guest" | "staff" | "admin";
}

const SEED_USERS: readonly SeedUser[] = [
  {
    name: "Guest User",
    email: "guest@example.com",
    password: "Passw0rd!123",
    role: "guest",
  },
  {
    name: "Staff User",
    email: "staff@example.com",
    password: "Passw0rd!123",
    role: "staff",
  },
  {
    name: "Admin User",
    email: "admin@example.com",
    password: "Passw0rd!123",
    role: "admin",
  },
];

function loadDotEnvFile(envPath: string): void {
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

async function main(): Promise<void> {
  loadDotEnvFile(path.resolve(process.cwd(), ".env"));

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to seed auth users");
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
  });

  try {
    for (const user of SEED_USERS) {
      const passwordHash = await argon2.hash(user.password);
      const result = await pool.query<{ id: number; email: string; role: string }>(
        `INSERT INTO auth.users (name, email, password_hash, role)
         VALUES ($1, lower($2), $3, $4)
         ON CONFLICT (lower(email))
         DO UPDATE SET
           name = EXCLUDED.name,
           password_hash = EXCLUDED.password_hash,
           role = EXCLUDED.role,
           updated_at = NOW()
         RETURNING id, email, role`,
        [user.name, user.email, passwordHash, user.role],
      );

      const seeded = result.rows[0];
      if (!seeded) {
        throw new Error(`Failed to upsert seed user ${user.email}`);
      }
      console.log(`Seeded ${seeded.role} user id=${seeded.id} email=${seeded.email}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("Auth seed failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
