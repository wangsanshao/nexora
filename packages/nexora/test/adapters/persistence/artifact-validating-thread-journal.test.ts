import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ArtifactValidatingThreadJournal } from "../../../src/adapters/persistence/artifact-validating-thread-journal.js";
import { FilesystemArtifactStore } from "../../../src/adapters/persistence/filesystem-artifact-store.js";
import { JsonlThreadJournal } from "../../../src/adapters/persistence/jsonl-thread-journal.js";
import { InMemoryThreadJournal } from "../../../src/adapters/persistence/in-memory-thread-journal.js";
import { modelItemId, threadId, turnId } from "../../../src/domain/model.js";
import type { ThreadRecord } from "../../../src/domain/records.js";
import { ArtifactStoreTerminalFailureError, type ArtifactReference } from "../../../src/ports/artifact-store.js";
import { createRecordFactory } from "../../domain/record-fixture.js";
import { PNG_IMAGE, JPEG_IMAGE } from "../../fixtures/image-input-fixture.js";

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

  it("verifies embedded images once and includes them as orphan roots without raw reference records", async () => {
    const root = tempRoot();
    const store = artifactStore(root);
    const reference = store.put({ threadId: THREAD_ID, content: PNG_IMAGE });
    const image = { artifact: reference, mediaType: "image/png" as const, width: 1, height: 1, detail: "low" as const };
    const factory = createRecordFactory({ thread: THREAD_ID });
    const records = [factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: turnId("turn-1") }),
      factory.record({ type: "modelItem.appended", item: { itemType: "user_message", itemId: modelItemId("image-1"), threadId: THREAD_ID,
        turnId: turnId("turn-1"), text: "Describe", images: [image] } }),
      factory.record({ type: "turn.steerQueued", turnId: turnId("turn-1"), item: { itemType: "user_message", itemId: modelItemId("image-2"),
        threadId: THREAD_ID, turnId: turnId("turn-1"), text: "Followup", images: [image] } }),
      factory.record({ type: "artifact.referenced", reference })];
    const verify = vi.spyOn(store, "verify");
    const scan = vi.spyOn(store, "scanOrphans");
    const inner = new InMemoryThreadJournal(THREAD_ID, records);
    const validating = new ArtifactValidatingThreadJournal(inner, store, THREAD_ID);
    await expect(validating.readAll()).resolves.toEqual(records);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith({ threadId: THREAD_ID, referencedArtifacts: [reference] }, undefined);
    expect(validating.lastOrphanScanReport?.orphanArtifacts).toEqual([]);
  });

  it("verifies every embedded reference before delegating append", async () => {
    const root = tempRoot();
    const store = artifactStore(root);
    const first = store.put({ threadId: THREAD_ID, content: PNG_IMAGE });
    const second = store.put({ threadId: THREAD_ID, content: JPEG_IMAGE });
    rmSync(path.resolve(root, second.relativePath));
    const inner = new InMemoryThreadJournal(THREAD_ID);
    const append = vi.spyOn(inner, "append");
    const verify = vi.spyOn(store, "verify");
    const validating = new ArtifactValidatingThreadJournal(inner, store, THREAD_ID);
    const record = createRecordFactory({ thread: THREAD_ID }).record({ type: "modelItem.appended", item: {
      itemType: "user_message", itemId: modelItemId("image-1"), threadId: THREAD_ID, turnId: turnId("turn-1"), text: "Describe",
      images: [{ artifact: first, mediaType: "image/png", width: 1, height: 1, detail: "low" },
        { artifact: second, mediaType: "image/jpeg", width: 1, height: 1, detail: "low" }],
    } });
    await expect(validating.append(record)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(append).not.toHaveBeenCalled();
    expect(inner.readAll()).toEqual([]);
  });

  it("appends the validated image snapshot even when callers mutate during asynchronous verification", async () => {
    const store = artifactStore(tempRoot());
    const reference = store.put({ threadId: THREAD_ID, content: PNG_IMAGE });
    const inner = new InMemoryThreadJournal(THREAD_ID);
    const append = vi.spyOn(inner, "append");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const verify = vi.fn(async (artifact: ArtifactReference) => {
      await gate;
      return store.verify(artifact);
    });
    const validating = new ArtifactValidatingThreadJournal(inner, {
      verify,
      scanOrphans: store.scanOrphans.bind(store),
    }, THREAD_ID);
    const record = createRecordFactory({ thread: THREAD_ID }).record({ type: "modelItem.appended", item: {
      itemType: "user_message", itemId: modelItemId("image-1"), threadId: THREAD_ID, turnId: turnId("turn-1"), text: "Describe",
      images: [{ artifact: reference, mediaType: "image/png", width: 1, height: 1, detail: "low" }],
    } });
    const expected = structuredClone(record);
    const pending = validating.append(record);
    expect(verify).toHaveBeenCalledTimes(1);
    Object.assign(reference, { sizeBytes: reference.sizeBytes + 1 });
    release();
    await expect(pending).resolves.toEqual({ recordSequence: 1 });
    expect(append).toHaveBeenCalledWith(expected, undefined);
    expect(inner.readAll()).toEqual([expected]);
  });

  it("rejects conflicting duplicate embedded references and cross-thread images before delegate append", async () => {
    const root = tempRoot();
    const store = artifactStore(root);
    const reference = store.put({ threadId: THREAD_ID, content: PNG_IMAGE });
    const inner = new InMemoryThreadJournal(THREAD_ID);
    const append = vi.spyOn(inner, "append");
    const verify = vi.spyOn(store, "verify");
    const validating = new ArtifactValidatingThreadJournal(inner, store, THREAD_ID);
    const image = { artifact: reference, mediaType: "image/png" as const, width: 1, height: 1, detail: "low" as const };
    for (const images of [[image, { ...image, artifact: { ...reference, sizeBytes: reference.sizeBytes + 1 } }],
      [{ ...image, artifact: { ...reference, threadId: threadId("other-thread") } }]]) {
      const record = createRecordFactory({ thread: THREAD_ID }).record({ type: "modelItem.appended", item: {
        itemType: "user_message", itemId: modelItemId("image-1"), threadId: THREAD_ID, turnId: turnId("turn-1"), text: "Describe", images,
      } });
      await expect(validating.append(record)).rejects.toBeInstanceOf(Error);
    }
    expect(verify).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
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
