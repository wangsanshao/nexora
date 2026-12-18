import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FilesystemArtifactStore } from "../../../src/adapters/persistence/filesystem-artifact-store.js";
import { JsonlThreadJournal } from "../../../src/adapters/persistence/jsonl-thread-journal.js";
import { createProductionThreadStorage } from "../../../src/adapters/persistence/production-thread-storage.js";
import { ProductionSideEffectSafetyGate } from "../../../src/application/tools/side-effect-safety-gate.js";
import { threadId } from "../../../src/domain/model.js";
import { ArtifactStoreTerminalFailureError } from "../../../src/ports/artifact-store.js";
import { ThreadJournalTerminalFailureError } from "../../../src/ports/thread-journal.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";
import { createProductionFaultHarness } from "./production-fault-injection-harness.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

const THREAD_ID = threadId("thread-1");
let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function tempRoot(prefix = "nexora-production-fault-"): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

describe("production persistence fault injection", () => {
  it("keeps JSONL journal sticky-failed when create-time directory sync fails", () => {
    const root = tempRoot();
    const harness = createProductionFaultHarness({ operation: "syncDirectory", timing: "before" });
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, path.join(root, "journal.jsonl"), {
      durabilityHooks: { ...testDurabilityHooks, ...harness.hooks },
      stateDirectoryHooks: testStateDirectoryHooks,
    });
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });

    expect(() => journal.append(record)).toThrow(ThreadJournalTerminalFailureError);
    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow(ThreadJournalTerminalFailureError);
    expect(() => journal.readAll()).toThrow(ThreadJournalTerminalFailureError);
    expect(harness.events.some((event) => event.startsWith("syncDirectory:"))).toBe(true);
  });

  it("keeps artifact store sticky-failed when temp file sync fails", () => {
    const root = tempRoot();
    const harness = createProductionFaultHarness({ operation: "syncFile", timing: "before" });
    const store = new FilesystemArtifactStore({
      stateRoot: root,
      maxArtifactBytes: 1024,
      maxTotalArtifactBytes: 4096,
      minFreeBytes: 0,
      hooks: harness.hooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });

    expect(() => store.put({ threadId: THREAD_ID, content: Buffer.from("hello") })).toThrow(ArtifactStoreTerminalFailureError);
    expect(() => store.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] })).toThrow(ArtifactStoreTerminalFailureError);
    expect(harness.events.some((event) => event.startsWith("syncFile:"))).toBe(true);
  });

  it("retains allowed orphan artifacts when rename succeeded before acknowledgement failed", async () => {
    const root = tempRoot();
    const harness = createProductionFaultHarness({ operation: "rename", timing: "after" });
    const store = new FilesystemArtifactStore({
      stateRoot: root,
      maxArtifactBytes: 1024,
      maxTotalArtifactBytes: 4096,
      minFreeBytes: 0,
      hooks: harness.hooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });

    expect(() => store.put({ threadId: THREAD_ID, content: Buffer.from("orphan") })).toThrow(ArtifactStoreTerminalFailureError);
    const storage = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: root,
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });

    await expect(storage.journal.readAll()).resolves.toEqual([]);
    expect(await storage.artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] })).toMatchObject({ orphanBytes: 6 });
  });

  it("fails closed when a durable artifact reference points to tampered content", async () => {
    const root = tempRoot();
    const storage = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: root,
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });
    const reference = await storage.artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const factory = createRecordFactory({ thread: THREAD_ID });
    const created = factory.record({ type: "thread.created", configRevision: "config-1" });
    const referenced = factory.record({ type: "artifact.referenced", reference });
    await storage.journal.append(created);
    await storage.journal.barrier({ throughRecordSequence: created.recordSequence });
    await storage.journal.append(referenced);
    await storage.journal.barrier({ throughRecordSequence: referenced.recordSequence });
    await storage.journal.close?.();
    writeFileSync(path.resolve(root, reference.relativePath), "tampered");

    const reloaded = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: root,
      ownerLabel: "test-owner-reloaded",
      artifactLimits: { minFreeBytes: 0 },
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });

    await expect(reloaded.journal.readAll()).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
  });

  it("keeps write side effects denied for a tool without a preimage guard", () => {
    const storage = createProductionThreadStorage({
      threadId: THREAD_ID,
      stateRoot: tempRoot(),
      ownerLabel: "test-owner",
      artifactLimits: { minFreeBytes: 0 },
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });
    const gate = new ProductionSideEffectSafetyGate({ durability: storage.durability, allowedWriteTools: ["apply_patch"] });

    expect(gate.decide({ tool: { name: "apply_patch", sideEffect: "write" } })).toEqual({
      outcome: "deny",
      // Windows has no statfs-based local-filesystem evidence, so the real
      // durability probe reports `none` and the gate denies before it ever
      // reaches the missing-preimage-guard check. The `duplicate_guard_missing`
      // path itself is covered platform-independently in
      // side-effect-safety-gate.test.ts.
      reasonCode: process.platform === "win32" ? "durability_local_filesystem_unverified" : "duplicate_guard_missing",
    });
  });
});
