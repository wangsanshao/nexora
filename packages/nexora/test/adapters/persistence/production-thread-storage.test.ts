import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { InMemoryProjectionStore } from "../../../src/adapters/persistence/in-memory-projection-store.js";
import { supportsDirectorySync } from "../../../src/adapters/persistence/durability-sync.js";
import { createProductionThreadStorage, type ProductionThreadStorageOptions } from "../../../src/adapters/persistence/production-thread-storage.js";
import { threadId } from "../../../src/domain/model.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

const THREAD_ID = threadId("thread-1");
let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-production-storage-"));
  tempRoots.push(root);
  return root;
}

function createStorage(options: ProductionThreadStorageOptions) {
  return createProductionThreadStorage({
    durabilityHooks: testDurabilityHooks,
    stateDirectoryHooks: testStateDirectoryHooks,
    ...options,
  });
}

describe("createProductionThreadStorage", () => {
  it("creates a fenced validating journal and artifact store", async () => {
    const storage = createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
    });

    await expect(storage.journal.readAll()).resolves.toEqual([]);
    expect(storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") })).toMatchObject({
      threadId: THREAD_ID,
      sizeBytes: 5,
    });
  });

  it("wires an optional projection store into a projection sync", async () => {
    const projectionStore = new InMemoryProjectionStore();
    const storage = createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
      projectionStore,
    });
    expect(storage.projectionStore).toBe(projectionStore);
    expect(storage.projectionSync).not.toBeNull();

    await expect(storage.projectionSync!.sync(THREAD_ID)).resolves.toEqual({ outcome: "current", watermark: 0, appliedRecords: 0 });
  });

  it("leaves projection sync disabled when no store is supplied", () => {
    const storage = createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
    });

    expect(storage.projectionStore).toBeNull();
    expect(storage.projectionSync).toBeNull();
  });

  it("exposes state path durability probe results without enabling production durability", () => {
    const storage = createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
    });

    const directorySync = supportsDirectorySync();
    expect(storage.durability).toMatchObject({
      verified: false,
      reasonCode: directorySync ? "production_durability_unverified" : "state_directory_sync_unverified",
      statePathProbe: {
        primitiveProbeVerified: true,
        fileSyncVerified: true,
        directorySyncVerified: directorySync,
        atomicRenameVerified: true,
      },
    });
  });

  it("fails closed before creating storage when a controlled-directory parent sync fails", () => {
    expect(() => createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
      durabilityHooks: { syncDirectory() { throw new Error("directory sync failed"); } },
    })).toThrow("directory sync failed");
  });

  it("supports explicit legacy JSONL and default segmented layouts", async () => {
    const segmented = createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "segmented-owner",
      artifactLimits: { minFreeBytes: 0 },
      journalSegmentLimits: { maxSegmentRecords: 1 },
    });
    await expect(segmented.journal.readAll()).resolves.toEqual([]);

    const legacy = createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "legacy-owner",
      artifactLimits: { minFreeBytes: 0 },
      journalLayout: "legacy-jsonl",
    });
    await expect(legacy.journal.readAll()).resolves.toEqual([]);
  });

  it("retains normal orphan crash-window artifacts without disabling startup", async () => {
    const storage = createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
    });
    storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("orphan") });

    await expect(storage.journal.readAll()).resolves.toEqual([]);
  });
});
