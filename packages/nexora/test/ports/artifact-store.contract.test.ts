import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FilesystemArtifactStore } from "../../src/adapters/persistence/filesystem-artifact-store.js";
import { threadId } from "../../src/domain/model.js";
import type { ArtifactStore } from "../../src/ports/artifact-store.js";

import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";

const THREAD_ID = threadId("thread-1");

let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-artifact-contract-"));
  tempRoots.push(root);
  return root;
}

function store(root = tempRoot()): ArtifactStore {
  return new FilesystemArtifactStore({
    stateRoot: root,
    hooks: testDurabilityHooks,
    stateDirectoryHooks: testStateDirectoryHooks,
    maxArtifactBytes: 1024,
    maxTotalArtifactBytes: 4096,
    minFreeBytes: 0,
  });
}

describe("ArtifactStore contract", () => {
  it("puts, verifies, reads, and scans referenced artifacts", async () => {
    const artifactStore = store();
    const content = Buffer.from("hello artifact", "utf8");

    const reference = await artifactStore.put({ threadId: THREAD_ID, content });

    expect(reference.schemaVersion).toBe(1);
    expect(reference.threadId).toBe(THREAD_ID);
    expect(reference.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(reference.artifactId).toBe(reference.hash);
    expect(reference.sizeBytes).toBe(content.byteLength);
    expect((await artifactStore.verify(reference)).verified).toBe(true);
    expect(Buffer.from(await artifactStore.read(reference)).toString("utf8")).toBe("hello artifact");
    expect(await artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [reference] })).toMatchObject({
      totalArtifactsScanned: 1,
      orphanArtifacts: [],
      orphanBytes: 0,
      temporaryArtifacts: [],
      temporaryBytes: 0,
    });
  });
});
