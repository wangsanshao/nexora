import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { InMemoryProjectionStore } from "../../../src/adapters/persistence/in-memory-projection-store.js";
import { createProductionThreadStorage, type ProductionThreadStorageOptions } from "../../../src/adapters/persistence/production-thread-storage.js";
import { ensureThreadDirectory, threadJournalPath } from "../../../src/adapters/persistence/state-directory.js";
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

    expect(storage.durability.statePathProbe).toMatchObject({
      primitiveProbeVerified: true,
      fileSyncVerified: true,
      directorySyncVerified: true,
      atomicRenameVerified: true,
    });
    // A local whitelisted filesystem claims process-crash (or os-crash when
    // crash-injection evidence exists, e.g. macOS APFS); anything else must
    // stay at `none` with a reason rather than guessing.
    if (storage.durability.tier === "process-crash" || storage.durability.tier === "os-crash") {
      expect(storage.durability.reasonCode).toBeNull();
    } else {
      expect(storage.durability).toMatchObject({ tier: "none", reasonCode: "durability_local_filesystem_unverified" });
    }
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
    expect(segmented.supportsImageInput).toBe(true);

    const legacy = createStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "legacy-owner",
      artifactLimits: { minFreeBytes: 0 },
      journalLayout: "legacy-jsonl",
    });
    await expect(legacy.journal.readAll()).resolves.toEqual([]);
    expect(legacy.supportsImageInput).toBe(false);
  });

  it("disables images when auto layout resolves an existing legacy journal", async () => {
    const root = tempRoot();
    ensureThreadDirectory(root, THREAD_ID, testStateDirectoryHooks);
    writeFileSync(threadJournalPath(root, THREAD_ID), "", { mode: 0o600 });
    const storage = createStorage({ threadId: THREAD_ID, stateRoot: root, ownerLabel: "auto-owner", artifactLimits: { minFreeBytes: 0 } });
    expect(storage.supportsImageInput).toBe(false);
    await expect(storage.journal.readAll()).resolves.toEqual([]);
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
