import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  backupProjectionDatabase,
  listProjectionBackups,
  removeProjectionDatabaseFiles,
} from "../../../src/adapters/persistence/projection-backup.js";
import {
  isProjectionCorruption,
  openProductionThreadProjection,
} from "../../../src/adapters/persistence/production-thread-storage.js";
import {
  projectionBackupDirectoryPath,
  projectionDatabasePath,
} from "../../../src/adapters/persistence/state-directory.js";
import { testStateDirectoryHooks } from "./test-state-directory-hooks.js";

const projectionWorkerUrl = new URL("../../../dist/adapters/persistence/sqlite-projection-worker.js", import.meta.url);
const projectionWorkerBuilt = existsSync(projectionWorkerUrl);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-projection-backup-"));
  roots.push(root);
  return root;
}

describe("backupProjectionDatabase", () => {
  it("copies the database and sidecars into a private timestamped directory", () => {
    const root = tempRoot();
    const databasePath = path.join(root, "projection.sqlite");
    writeFileSync(databasePath, "db", { mode: 0o600 });
    writeFileSync(`${databasePath}-wal`, "wal", { mode: 0o600 });
    const backupDirectory = path.join(root, "backups");

    const info = backupProjectionDatabase({
      databasePath,
      backupDirectory,
      now: () => Date.parse("2026-10-30T12:00:00.000Z"),
    });

    expect(info.files).toEqual(["projection.sqlite", "projection.sqlite-wal"]);
    expect(readFileSync(path.join(info.backupDirectory, "projection.sqlite"), "utf8")).toBe("db");
    expect(readFileSync(path.join(info.backupDirectory, "projection.sqlite-wal"), "utf8")).toBe("wal");
    if (process.platform !== "win32") {
      expect(statSync(info.backupDirectory).mode & 0o077).toBe(0);
      expect(statSync(path.join(info.backupDirectory, "projection.sqlite")).mode & 0o077).toBe(0);
    }
    expect(listProjectionBackups(backupDirectory)).toEqual(["2026-10-30T12-00-00-000Z"]);
  });

  it("prunes older backups beyond the configured cap", () => {
    const root = tempRoot();
    const databasePath = path.join(root, "projection.sqlite");
    writeFileSync(databasePath, "db", { mode: 0o600 });
    const backupDirectory = path.join(root, "backups");

    for (const minute of [1, 2, 3]) {
      backupProjectionDatabase({
        databasePath,
        backupDirectory,
        maxBackups: 2,
        now: () => Date.parse(`2026-10-30T12:0${minute}:00.000Z`),
      });
    }

    expect(listProjectionBackups(backupDirectory)).toEqual([
      "2026-10-30T12-03-00-000Z",
      "2026-10-30T12-02-00-000Z",
    ]);
  });

  it("fails when there is nothing to back up", () => {
    const root = tempRoot();
    expect(() =>
      backupProjectionDatabase({ databasePath: path.join(root, "missing.sqlite"), backupDirectory: path.join(root, "backups") }),
    ).toThrow("found no files to copy");
  });

  it("removes the database and sidecars", () => {
    const root = tempRoot();
    const databasePath = path.join(root, "projection.sqlite");
    for (const suffix of ["", "-wal", "-shm"]) {
      writeFileSync(`${databasePath}${suffix}`, "x", { mode: 0o600 });
    }

    removeProjectionDatabaseFiles(databasePath);

    expect(existsSync(databasePath)).toBe(false);
    expect(existsSync(`${databasePath}-wal`)).toBe(false);
    expect(existsSync(`${databasePath}-shm`)).toBe(false);
  });
});

describe("isProjectionCorruption", () => {
  it("recognizes sqlite corruption through the cause chain", () => {
    const wrapped = new Error("Projection worker crashed", {
      cause: new Error("file is not a database"),
    });
    expect(isProjectionCorruption(wrapped)).toBe(true);
    expect(isProjectionCorruption(new Error("database disk image is malformed"))).toBe(true);
    expect(isProjectionCorruption(new Error("schema is newer than this runtime"))).toBe(false);
    expect(isProjectionCorruption("nope")).toBe(false);
  });
});

describe.runIf(projectionWorkerBuilt)("projection corruption recovery", () => {
  it("backs up a corrupt database and recreates it", async () => {
    const stateRoot = tempRoot();
    writeFileSync(projectionDatabasePath(stateRoot), "not a sqlite database", { mode: 0o600 });
    const onRecovered = vi.fn();

    const store = await openProductionThreadProjection({
      stateRoot,
      workerUrl: projectionWorkerUrl,
      stateDirectoryHooks: testStateDirectoryHooks,
      onRecovered,
    });
    try {
      await expect(store.listThreads()).resolves.toEqual([]);
    } finally {
      await store.close();
    }

    expect(onRecovered).toHaveBeenCalledTimes(1);
    const info = onRecovered.mock.calls[0]![0] as { backupDirectory: string; files: string[] };
    expect(info.files).toEqual(["projection.sqlite"]);
    expect(readFileSync(path.join(info.backupDirectory, "projection.sqlite"), "utf8")).toBe("not a sqlite database");
    expect(listProjectionBackups(projectionBackupDirectoryPath(stateRoot))).toHaveLength(1);
  });

  it("fails closed without recovery when requested", async () => {
    const stateRoot = tempRoot();
    writeFileSync(projectionDatabasePath(stateRoot), "not a sqlite database", { mode: 0o600 });

    await expect(
      openProductionThreadProjection({
        stateRoot,
        workerUrl: projectionWorkerUrl,
        stateDirectoryHooks: testStateDirectoryHooks,
        recoverCorrupt: false,
      }),
    ).rejects.toThrow("not a database");
    expect(existsSync(projectionBackupDirectoryPath(stateRoot))).toBe(false);
  });

  it("does not back up or recreate a newer schema", async () => {
    const stateRoot = tempRoot();
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(projectionDatabasePath(stateRoot));
    database.exec("PRAGMA user_version = 2");
    database.close();

    await expect(
      openProductionThreadProjection({
        stateRoot,
        workerUrl: projectionWorkerUrl,
        stateDirectoryHooks: testStateDirectoryHooks,
      }),
    ).rejects.toThrow("newer than this runtime");
    expect(existsSync(projectionBackupDirectoryPath(stateRoot))).toBe(false);
  });
});
