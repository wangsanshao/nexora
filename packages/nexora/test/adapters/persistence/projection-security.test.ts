import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { backupProjectionDatabase } from "../../../src/adapters/persistence/projection-backup.js";
import { openProductionThreadProjection } from "../../../src/adapters/persistence/production-thread-storage.js";
import { SqliteProjectionCore } from "../../../src/adapters/persistence/sqlite-projection-core.js";
import {
  projectionBackupDirectoryPath,
  projectionDatabasePath,
} from "../../../src/adapters/persistence/state-directory.js";

const projectionWorkerUrl = new URL("../../../dist/adapters/persistence/sqlite-projection-worker.js", import.meta.url);
const projectionWorkerBuilt = existsSync(projectionWorkerUrl);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-projection-security-"));
  roots.push(root);
  return root;
}

describe("projection path safety", () => {
  it.runIf(process.platform !== "win32")("rejects a symlinked database file", async () => {
    const root = tempRoot();
    const target = path.join(root, "target.sqlite");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, projectionDatabasePath(root));

    await expect(SqliteProjectionCore.open({ databasePath: projectionDatabasePath(root) })).rejects.toThrow(
      "must not be a symlink",
    );
  });

  it.runIf(process.platform !== "win32")("rejects a symlinked WAL sidecar", async () => {
    const root = tempRoot();
    const target = path.join(root, "target-wal");
    writeFileSync(target, "", { mode: 0o600 });
    symlinkSync(target, `${projectionDatabasePath(root)}-wal`);

    await expect(SqliteProjectionCore.open({ databasePath: projectionDatabasePath(root) })).rejects.toThrow(
      "must not be a symlink",
    );
  });

  it.runIf(process.platform !== "win32")("rejects a symlinked backup directory", () => {
    const root = tempRoot();
    const outside = tempRoot();
    writeFileSync(projectionDatabasePath(root), "corrupt", { mode: 0o600 });
    symlinkSync(outside, projectionBackupDirectoryPath(root));

    expect(() =>
      backupProjectionDatabase({
        databasePath: projectionDatabasePath(root),
        backupDirectory: projectionBackupDirectoryPath(root),
      }),
    ).toThrow("must not be a symlink");
  });
});

describe("projection state directory privacy", () => {
  it.runIf(process.platform !== "win32")("rejects a state directory that is not private", async () => {
    const stateRoot = tempRoot();
    chmodSync(stateRoot, 0o755);

    await expect(openProductionThreadProjection({ stateRoot, workerUrl: projectionWorkerUrl })).rejects.toThrow(
      "private to the current user",
    );
  });

  it("requires a Windows ACL hook when the platform is win32", async () => {
    const stateRoot = tempRoot();

    await expect(
      openProductionThreadProjection({ stateRoot, workerUrl: projectionWorkerUrl, stateDirectoryHooks: { platform: "win32" } }),
    ).rejects.toThrow("verified private ACL hook");
  });

  it.skipIf(!projectionWorkerBuilt)("opens with an explicit fake Windows ACL hook", async () => {
    const stateRoot = tempRoot();
    const store = await openProductionThreadProjection({
      stateRoot,
      workerUrl: projectionWorkerUrl,
      stateDirectoryHooks: { platform: "win32", ensureWindowsAcl: () => undefined, syncDirectory: () => undefined },
    });
    try {
      await expect(store.listThreads()).resolves.toEqual([]);
    } finally {
      await store.close();
    }
  });
});
