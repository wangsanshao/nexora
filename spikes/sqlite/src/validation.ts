import assert from "node:assert/strict";

import type {
  DriverId,
  DriverValidationResult,
  SqlRow,
  SyncConnection,
} from "./driver-contract.js";

function readNumber(row: SqlRow | undefined, key: string): number {
  const value = row?.[key];
  assert(typeof value === "number", `${key} must be a number`);
  return value;
}

function readString(row: SqlRow | undefined, key: string): string {
  const value = row?.[key];
  assert(typeof value === "string", `${key} must be a string`);
  return value;
}

function rollback(connection: SyncConnection): void {
  connection.exec("ROLLBACK");
}

export function validateConnection(
  candidate: DriverId,
  connection: SyncConnection,
): Omit<DriverValidationResult, "workerClosed"> {
  connection.exec("PRAGMA foreign_keys = ON");
  connection.exec("PRAGMA busy_timeout = 250");
  connection.exec("PRAGMA journal_mode = WAL");

  const sqliteVersion = readString(
    connection.prepare("SELECT sqlite_version() AS version").get(),
    "version",
  );
  const journalMode = readString(connection.prepare("PRAGMA journal_mode").get(), "journal_mode");
  const foreignKeys = readNumber(connection.prepare("PRAGMA foreign_keys").get(), "foreign_keys");
  const busyTimeout = readNumber(connection.prepare("PRAGMA busy_timeout").get(), "timeout");

  connection.exec("BEGIN IMMEDIATE");
  connection.exec(`
    CREATE TABLE projection_metadata (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      watermark INTEGER NOT NULL
    );
    INSERT INTO projection_metadata (singleton, watermark) VALUES (1, 0);
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL
    );
    CREATE TABLE turns (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id)
    );
    CREATE TABLE integer_probe (
      value INTEGER NOT NULL
    );
    PRAGMA user_version = 1;
  `);
  connection.exec("COMMIT");

  let migrationRolledBack = false;
  connection.exec("BEGIN IMMEDIATE");
  try {
    connection.exec("CREATE TABLE migration_probe (id INTEGER PRIMARY KEY)");
    connection.exec("PRAGMA user_version = 2");
    connection.exec("THIS IS NOT VALID SQL");
    connection.exec("COMMIT");
  } catch {
    rollback(connection);
    const probe = connection
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_probe'")
      .get();
    const version = readNumber(connection.prepare("PRAGMA user_version").get(), "user_version");
    migrationRolledBack = probe === undefined && version === 1;
  }

  connection.exec("BEGIN IMMEDIATE");
  connection.prepare("INSERT INTO threads (id, title) VALUES (?, ?)").run("thread-1", "Committed");
  connection.prepare("UPDATE projection_metadata SET watermark = ? WHERE singleton = 1").run(1);
  connection.exec("COMMIT");

  let projectionRolledBack = false;
  connection.exec("BEGIN IMMEDIATE");
  try {
    connection.prepare("INSERT INTO threads (id, title) VALUES (?, ?)").run("thread-2", "Rolled back");
    connection.prepare("UPDATE projection_metadata SET watermark = ? WHERE singleton = 1").run(2);
    connection.prepare("INSERT INTO threads (id, title) VALUES (?, ?)").run("thread-1", "Duplicate");
    connection.exec("COMMIT");
  } catch {
    rollback(connection);
    const rolledBackThread = connection.prepare("SELECT id FROM threads WHERE id = ?").get("thread-2");
    const watermark = readNumber(
      connection.prepare("SELECT watermark FROM projection_metadata WHERE singleton = 1").get(),
      "watermark",
    );
    projectionRolledBack = rolledBackThread === undefined && watermark === 1;
  }

  assert.throws(() => {
    connection.prepare("INSERT INTO turns (id, thread_id) VALUES (?, ?)").run("turn-1", "missing");
  });

  connection.prepare("INSERT INTO integer_probe (value) VALUES (?)").run(Number.MAX_SAFE_INTEGER);
  assert.equal(
    readNumber(connection.prepare("SELECT value FROM integer_probe").get(), "value"),
    Number.MAX_SAFE_INTEGER,
  );
  connection.exec("INSERT INTO integer_probe (value) VALUES (9007199254740993)");
  assert.throws(() => connection.prepare("SELECT MAX(value) AS value FROM integer_probe").get());
  connection.exec("DELETE FROM integer_probe");

  const schemaVersion = readNumber(connection.prepare("PRAGMA user_version").get(), "user_version");
  const watermark = readNumber(
    connection.prepare("SELECT watermark FROM projection_metadata WHERE singleton = 1").get(),
    "watermark",
  );
  const threadCount = readNumber(connection.prepare("SELECT COUNT(*) AS count FROM threads").get(), "count");

  assert.equal(journalMode.toLowerCase(), "wal");
  assert.equal(foreignKeys, 1);
  assert.equal(busyTimeout, 250);
  assert.equal(schemaVersion, 1);
  assert.equal(watermark, 1);
  assert.equal(threadCount, 1);
  assert.equal(migrationRolledBack, true);
  assert.equal(projectionRolledBack, true);

  return {
    busyTimeout,
    candidate,
    foreignKeys,
    journalMode,
    migrationRolledBack,
    projectionRolledBack,
    schemaVersion,
    sqliteVersion,
    threadCount,
    watermark,
  };
}
