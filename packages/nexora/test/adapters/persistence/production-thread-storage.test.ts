import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createProductionThreadStorage } from "../../../src/adapters/persistence/production-thread-storage.js";
import { threadId } from "../../../src/domain/model.js";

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

describe("createProductionThreadStorage", () => {
  it("creates a fenced validating journal and artifact store", async () => {
    const storage = createProductionThreadStorage({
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

  it("exposes state path durability probe results without enabling production durability", () => {
    const storage = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
    });

    expect(storage.durability).toMatchObject({
      verified: false,
      reasonCode: "production_durability_unverified",
      statePathProbe: {
        primitiveProbeVerified: true,
        fileSyncVerified: true,
        directorySyncVerified: true,
        atomicRenameVerified: true,
      },
    });
  });

  it("fails closed before creating storage when a controlled-directory parent sync fails", () => {
    expect(() => createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
      durabilityHooks: { syncDirectory() { throw new Error("directory sync failed"); } },
    })).toThrow("directory sync failed");
  });

  it("supports explicit legacy JSONL and default segmented layouts", async () => {
    const segmented = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "segmented-owner",
      artifactLimits: { minFreeBytes: 0 },
      journalSegmentLimits: { maxSegmentRecords: 1 },
    });
    await expect(segmented.journal.readAll()).resolves.toEqual([]);

    const legacy = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "legacy-owner",
      artifactLimits: { minFreeBytes: 0 },
      journalLayout: "legacy-jsonl",
    });
    await expect(legacy.journal.readAll()).resolves.toEqual([]);
  });

  it("retains normal orphan crash-window artifacts without disabling startup", async () => {
    const storage = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
    });
    storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("orphan") });

    await expect(storage.journal.readAll()).resolves.toEqual([]);
  });
});
