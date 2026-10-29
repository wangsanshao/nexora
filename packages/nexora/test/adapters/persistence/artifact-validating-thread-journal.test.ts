import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ArtifactValidatingThreadJournal } from "../../../src/adapters/persistence/artifact-validating-thread-journal.js";
import { FilesystemArtifactStore } from "../../../src/adapters/persistence/filesystem-artifact-store.js";
import { JsonlThreadJournal } from "../../../src/adapters/persistence/jsonl-thread-journal.js";
import { InMemoryThreadJournal } from "../../../src/adapters/persistence/in-memory-thread-journal.js";
import { threadId } from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import { ArtifactStoreTerminalFailureError, type ArtifactReference } from "../../../src/ports/artifact-store.js";
import { createRecordFactory } from "../../domain/record-fixture.js";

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
  const root = mkdtempSync(path.join(tmpdir(), "nexora-artifact-journal-"));
  tempRoots.push(root);
  return root;
}

function artifactStore(root: string): FilesystemArtifactStore {
  return new FilesystemArtifactStore({
    stateRoot: root,
    stateDirectoryHooks: testStateDirectoryHooks,
    hooks: testDurabilityHooks,
    maxArtifactBytes: 1024,
    maxTotalArtifactBytes: 4096,
    minFreeBytes: 0,
  });
}

function referenceRecord(reference: ArtifactReference): ThreadRecord[] {
  const factory = createRecordFactory({ thread: THREAD_ID });
  return [
    factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "artifact.referenced", reference }),
  ];
}

describe("ArtifactValidatingThreadJournal", () => {
  it("validates artifact references when reading journal records", async () => {
    const root = tempRoot();
    const store = artifactStore(root);
    const reference = store.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const journal = new JsonlThreadJournal(THREAD_ID, path.join(root, "thread.jsonl"), { durabilityHooks: testDurabilityHooks, stateDirectoryHooks: testStateDirectoryHooks });
    for (const record of referenceRecord(reference)) {
      journal.append(record);
      journal.barrier({ throughRecordSequence: record.recordSequence });
    }
    const reloaded = new ArtifactValidatingThreadJournal(
      new JsonlThreadJournal(THREAD_ID, path.join(root, "thread.jsonl"), { durabilityHooks: testDurabilityHooks, stateDirectoryHooks: testStateDirectoryHooks }),
      store,
      THREAD_ID,
    );

    await expect(reloaded.readAll()).resolves.toHaveLength(2);
  });

  it("fails closed when a referenced artifact is missing", async () => {
    const root = tempRoot();
    const store = artifactStore(root);
    const reference = store.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    rmSync(path.resolve(root, reference.relativePath));
    const journal = new InMemoryThreadJournal(THREAD_ID, referenceRecord(reference));
    const validating = new ArtifactValidatingThreadJournal(journal, store, THREAD_ID);

    await expect(validating.readAll()).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
  });

  it("fails closed when a referenced artifact hash or size does not match", async () => {
    const root = tempRoot();
    const store = artifactStore(root);
    const reference = store.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    writeFileSync(path.resolve(root, reference.relativePath), "tampered");
    const journal = new InMemoryThreadJournal(THREAD_ID, referenceRecord(reference));
    const validating = new ArtifactValidatingThreadJournal(journal, store, THREAD_ID);

    await expect(validating.readAll()).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
  });

  it("retains and reports allowed orphan crash-window artifacts during read", async () => {
    const root = tempRoot();
    const store = artifactStore(root);
    store.put({ threadId: THREAD_ID, content: Buffer.from("orphan") });
    const journal = new InMemoryThreadJournal(THREAD_ID, []);
    const validating = new ArtifactValidatingThreadJournal(journal, store, THREAD_ID);

    await expect(validating.readAll()).resolves.toEqual([]);
    expect(validating.lastOrphanScanReport?.orphanArtifacts).toHaveLength(1);
  });

  it("validates before appending artifact references", async () => {
    const root = tempRoot();
    const store = artifactStore(root);
    const reference = store.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    rmSync(path.resolve(root, reference.relativePath));
    const inner = new InMemoryThreadJournal(THREAD_ID);
    const validating = new ArtifactValidatingThreadJournal(inner, store, THREAD_ID);
    const records = referenceRecord(reference);

    await expect(validating.append(records[1]!)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(inner.readAll()).toHaveLength(0);
  });
});
