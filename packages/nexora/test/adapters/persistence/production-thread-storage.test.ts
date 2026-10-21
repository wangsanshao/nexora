import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createProductionThreadStorage } from "../../../src/adapters/persistence/production-thread-storage.js";
import { threadId } from "../../../src/domain/model.js";
import { ArtifactStoreTerminalFailureError } from "../../../src/ports/artifact-store.js";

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

  it("fails closed when state path durability probe fails", () => {
    const storage = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
      durabilityHooks: {
        syncDirectory() {
          throw new Error("directory sync failed");
        },
      },
    });

    expect(storage.durability).toMatchObject({
      verified: false,
      reasonCode: "state_directory_sync_unverified",
      statePathProbe: { primitiveProbeVerified: false },
    });
  });

  it("fails closed when startup orphan scan finds artifacts without journal references", async () => {
    const storage = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
    });
    storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("orphan") });

    await expect(storage.journal.readAll()).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
  });
});
