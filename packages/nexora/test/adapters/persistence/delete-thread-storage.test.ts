import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deleteThreadStorage,
  readThreadDeletionMarker,
  writeThreadDeletionMarker,
} from "../../../src/adapters/persistence/delete-thread-storage.js";
import { createProductionThreadStorage } from "../../../src/adapters/persistence/production-thread-storage.js";
import { SqliteProjectionStore } from "../../../src/adapters/persistence/sqlite-projection-store.js";
import {
  projectionDatabasePath,
  threadDeletionMarkerPath,
  threadDirectoryPath,
} from "../../../src/adapters/persistence/state-directory.js";
import { threadId } from "../../../src/domain/model.js";
import { createRecordFactory } from "../../domain/record-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

const THREAD_ID = threadId("thread-1");
const projectionWorkerUrl = new URL("../../../dist/adapters/persistence/sqlite-projection-worker.js", import.meta.url);
const projectionWorkerBuilt = existsSync(projectionWorkerUrl);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-delete-thread-"));
  roots.push(root);
  return root;
}

async function seedThread(stateRoot: string): Promise<void> {
  const storage = createProductionThreadStorage({
    threadId: THREAD_ID,
    stateRoot,
    ownerLabel: "seed",
    durabilityHooks: testDurabilityHooks,
    stateDirectoryHooks: testStateDirectoryHooks,
    artifactLimits: { minFreeBytes: 0 },
  });
  try {
    await storage.journal.append(createRecordFactory({ thread: THREAD_ID }).record({ type: "thread.created", configRevision: "config-1" }));
    await storage.journal.barrier({ throughRecordSequence: 1 });
    await storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
  } finally {
    await storage.journal.close();
  }
}

function deleteOptions(stateRoot: string, purgeProjection?: (id: typeof THREAD_ID) => Promise<void>) {
  return {
    stateRoot,
    threadId: THREAD_ID,
    ownerLabel: "delete-test",
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    ...(purgeProjection ? { purgeProjection } : {}),
  };
}

describe("deleteThreadStorage", () => {
  it("removes the Thread directory and reports artifact accounting", async () => {
    const stateRoot = tempRoot();
    await seedThread(stateRoot);
    const purgeProjection = vi.fn(async () => undefined);

    const result = await deleteThreadStorage(deleteOptions(stateRoot, purgeProjection));

    expect(result).toMatchObject({
      threadId: THREAD_ID,
      status: "deleted",
      resumed: false,
      removedArtifacts: 1,
      removedBytes: 5,
      scanTruncated: false,
    });
    expect(purgeProjection).toHaveBeenCalledWith(THREAD_ID);
    expect(existsSync(threadDirectoryPath(stateRoot, THREAD_ID))).toBe(false);
  });

  it("resumes an interrupted delete when the marker is already durable", async () => {
    const stateRoot = tempRoot();
    await seedThread(stateRoot);
    writeThreadDeletionMarker(stateRoot, THREAD_ID, { reason: "retention", hooks: testStateDirectoryHooks });

    const result = await deleteThreadStorage(deleteOptions(stateRoot));

    expect(result).toMatchObject({ status: "deleted", resumed: true });
    expect(existsSync(threadDirectoryPath(stateRoot, THREAD_ID))).toBe(false);
  });

  it("reconciles the projection when the Thread is already gone", async () => {
    const stateRoot = tempRoot();
    const purgeProjection = vi.fn(async () => undefined);

    const result = await deleteThreadStorage(deleteOptions(stateRoot, purgeProjection));

    expect(result).toMatchObject({ status: "already_deleted", resumed: false, removedArtifacts: 0 });
    expect(purgeProjection).toHaveBeenCalledWith(THREAD_ID);
  });

  it("fails closed while another writer holds the lock", async () => {
    const stateRoot = tempRoot();
    const storage = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot,
      ownerLabel: "writer",
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
      artifactLimits: { minFreeBytes: 0 },
    });
    await storage.journal.append(createRecordFactory({ thread: THREAD_ID }).record({ type: "thread.created", configRevision: "config-1" }));
    await storage.journal.barrier({ throughRecordSequence: 1 });
    try {
      await expect(deleteThreadStorage(deleteOptions(stateRoot))).rejects.toThrow("Thread lock is already held");
      expect(existsSync(threadDeletionMarkerPath(stateRoot, THREAD_ID))).toBe(false);
      expect(existsSync(threadDirectoryPath(stateRoot, THREAD_ID))).toBe(true);
    } finally {
      await storage.journal.close();
    }
  });

  it("converges on a malformed marker instead of blocking deletion", async () => {
    const stateRoot = tempRoot();
    await seedThread(stateRoot);
    writeFileSync(threadDeletionMarkerPath(stateRoot, THREAD_ID), "not-json", { mode: 0o600 });

    const result = await deleteThreadStorage(deleteOptions(stateRoot));

    expect(result).toMatchObject({ status: "deleted", resumed: true });
    expect(existsSync(threadDirectoryPath(stateRoot, THREAD_ID))).toBe(false);
  });

  it("is idempotent", async () => {
    const stateRoot = tempRoot();
    await seedThread(stateRoot);

    expect((await deleteThreadStorage(deleteOptions(stateRoot))).status).toBe("deleted");
    expect((await deleteThreadStorage(deleteOptions(stateRoot))).status).toBe("already_deleted");
  });

  it.skipIf(!projectionWorkerBuilt)("purges the real SQLite projection", async () => {
    const stateRoot = tempRoot();
    await seedThread(stateRoot);
    const store = await SqliteProjectionStore.open({
      databasePath: projectionDatabasePath(stateRoot),
      workerUrl: projectionWorkerUrl,
    });
    try {
      await store.applyConfirmed(
        [createRecordFactory({ thread: THREAD_ID }).record({ type: "thread.created", configRevision: "config-1" })],
        1,
      );
      expect(await store.getWatermark(THREAD_ID)).toBe(1);

      await deleteThreadStorage({
        ...deleteOptions(stateRoot),
        purgeProjection: async (id) => {
          await store.deleteThread(id);
        },
      });

      expect(await store.readThread(THREAD_ID)).toBeNull();
      expect(await store.listThreads()).toEqual([]);
    } finally {
      await store.close();
    }
  }, 30_000);

  it("reads back a marker and reports a missing one", async () => {
    const stateRoot = tempRoot();
    await seedThread(stateRoot);
    expect(readThreadDeletionMarker(stateRoot, THREAD_ID, testStateDirectoryHooks)).toEqual({ present: false, marker: null });

    const written = writeThreadDeletionMarker(stateRoot, THREAD_ID, {
      reason: "retention",
      now: () => Date.parse("2026-10-30T00:00:00.000Z"),
      hooks: testStateDirectoryHooks,
    });

    expect(readThreadDeletionMarker(stateRoot, THREAD_ID, testStateDirectoryHooks)).toEqual({
      present: true,
      marker: written,
    });
    expect(written).toEqual({
      schemaVersion: 1,
      threadId: THREAD_ID,
      requestedAt: "2026-10-30T00:00:00.000Z",
      reason: "retention",
    });
  });
});
