import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildBackupFilename,
  pruneOldBackups,
  resolveBackupS3Config,
} from "./backup-db";
import {
  assertSafeIdentifier,
  compareRowCounts,
  redactDatabaseUrl,
  rewriteConnectionUrlForContainer,
  withDatabaseName,
} from "./lib/dbBackupHelpers";
import { findLatestBackupFile, parseRestoreArgs, runRestore } from "./restore-db";

describe("backup-db and restore-db helpers", () => {
  it("formats timestamped .dump filenames without colons", () => {
    const fileName = buildBackupFilename(new Date("2026-12-01T16:40:25.123Z"));
    assert.equal(fileName, "hotel-backup-2026-12-01T16-40-25Z.dump");
  });

  it("prunes only .dump files older than 14 days while keeping recent dumps and non-dump files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotel-backup-prune-"));
    try {
      const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
      const dayMs = 24 * 60 * 60 * 1000;

      const oldFile = path.join(dir, "hotel-backup-2026-11-10T00-00-00Z.dump");
      const freshFile = path.join(dir, "hotel-backup-2026-11-28T00-00-00Z.dump");
      const keepFile = path.join(dir, ".gitkeep");

      fs.writeFileSync(oldFile, "old");
      fs.writeFileSync(freshFile, "fresh");
      fs.writeFileSync(keepFile, "");

      const oldTime = new Date(nowMs - 15 * dayMs);
      const freshTime = new Date(nowMs - 3 * dayMs);
      fs.utimesSync(oldFile, oldTime, oldTime);
      fs.utimesSync(freshFile, freshTime, freshTime);
      fs.utimesSync(keepFile, oldTime, oldTime);

      const deleted = pruneOldBackups(dir, 14, nowMs);
      assert.deepEqual(deleted, ["hotel-backup-2026-11-10T00-00-00Z.dump"]);
      assert.equal(fs.existsSync(oldFile), false);
      assert.equal(fs.existsSync(freshFile), true);
      assert.equal(fs.existsSync(keepFile), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enables S3 upload only when BACKUP_S3_BUCKET or BACKUP_UPLOAD_TO_S3=true is configured", () => {
    assert.equal(
      resolveBackupS3Config({ S3_BUCKET: "hotel-images", S3_ENDPOINT: "http://localhost:9000" }),
      null,
    );

    assert.deepEqual(
      resolveBackupS3Config({
        BACKUP_S3_BUCKET: "hotel-db-backups",
        BACKUP_S3_PREFIX: "/nightly",
        S3_ENDPOINT: "http://localhost:9000",
        S3_REGION: "us-east-1",
        S3_ACCESS_KEY: "ak",
        S3_SECRET_KEY: "sk",
      }),
      {
        bucket: "hotel-db-backups",
        prefix: "nightly/",
        endpoint: "http://localhost:9000",
        region: "us-east-1",
        accessKeyId: "ak",
        secretAccessKey: "sk",
      },
    );

    assert.equal(
      resolveBackupS3Config({ BACKUP_UPLOAD_TO_S3: "true", S3_BUCKET: "hotel-images" })?.bucket,
      "hotel-images",
    );
  });

  it("validates identifiers, rewrites DB URLs cleanly, and redacts credentials", () => {
    assert.equal(assertSafeIdentifier("hotel_restore_scratch", "database"), "hotel_restore_scratch");
    assert.throws(() => assertSafeIdentifier("bad;DROP TABLE", "database"), /Unsafe PostgreSQL/);

    assert.equal(
      redactDatabaseUrl("postgresql://hotel:secret@localhost:5432/hotel"),
      "postgresql://hotel:***@localhost:5432/hotel",
    );
    assert.equal(
      withDatabaseName("postgresql://hotel:secret@localhost:5432/hotel", "scratch_db"),
      "postgresql://hotel:secret@localhost:5432/scratch_db",
    );
    assert.equal(
      rewriteConnectionUrlForContainer("postgresql://hotel:secret@localhost:5433/hotel"),
      "postgresql://hotel:secret@127.0.0.1:5432/hotel",
    );
  });

  it("compares schema table row counts and highlights diffs", () => {
    const ok = compareRowCounts(
      { "auth.users": 3, "rooms.rooms": 12 },
      { "auth.users": 3, "rooms.rooms": 12 },
    );
    assert.equal(ok.matches, true);
    assert.equal(ok.totalTables, 2);
    assert.deepEqual(ok.diffs, []);

    const mismatch = compareRowCounts(
      { "auth.users": 3, "rooms.rooms": 12 },
      { "auth.users": 3, "bookings.bookings": 1 },
    );
    assert.equal(mismatch.matches, false);
    assert.deepEqual(mismatch.diffs, [
      { table: "bookings.bookings", source: null, target: 1 },
      { table: "rooms.rooms", source: 12, target: null },
    ]);
  });

  it("parses restore CLI flags and selects newest backup archive", () => {
    const parsed = parseRestoreArgs(
      [
        "--file",
        "./backups/test.dump",
        "--target-db",
        "scratch_db",
        "--recreate-target",
        "--verify",
      ],
      {},
    );
    assert.equal(parsed.filePath, "./backups/test.dump");
    assert.equal(parsed.targetDbName, "scratch_db");
    assert.equal(parsed.createTarget, true);
    assert.equal(parsed.recreateTarget, true);
    assert.equal(parsed.verifyPrimary, true);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotel-backup-latest-"));
    try {
      const older = path.join(dir, "a.dump");
      const newer = path.join(dir, "b.dump");
      fs.writeFileSync(older, "a");
      fs.writeFileSync(newer, "b");
      fs.utimesSync(older, new Date(1000), new Date(1000));
      fs.utimesSync(newer, new Date(5000), new Date(5000));
      assert.equal(findLatestBackupFile(dir), newer);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite primary DATABASE_URL without --yes/--force", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hotel-restore-guard-"));
    try {
      const dump = path.join(dir, "sample.dump");
      fs.writeFileSync(dump, "non-empty-placeholder");
      await assert.rejects(
        () =>
          runRestore({
            filePath: dump,
            targetUrl: "postgresql://hotel:pass@localhost:5432/hotel",
            primaryUrl: "postgresql://hotel:pass@localhost:5432/hotel",
          }),
        /Refusing to overwrite primary DATABASE_URL/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
