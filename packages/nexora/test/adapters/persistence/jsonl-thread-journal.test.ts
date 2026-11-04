import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { JsonlThreadJournal, type JsonlThreadJournalOptions } from "../../../src/adapters/persistence/jsonl-thread-journal.js";
import { assertNoCredentialFields, isCredentialFieldName, redactCredentialFields } from "../../../src/domain/credential-fields.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import { replayThread } from "../../../src/domain/reducer.js";
import { createStepSnapshotInput } from "../../fixtures/step-snapshot-fixture.js";
import {
  deleteThreadDirectory,
  ensureStateDirectory,
  ensureThreadDirectory,
  pruneThreadDirectories,
  threadJournalPath,
} from "../../../src/adapters/persistence/state-directory.js";
import { modelItemId, samplingStepId, threadId, toolCallId, turnId } from "../../../src/domain/model.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

function openJournal(file: string, options: JsonlThreadJournalOptions = {}): JsonlThreadJournal {
  return new JsonlThreadJournal(FIXTURE_THREAD_ID, file, {
    ...options,
    durabilityHooks: { ...testDurabilityHooks, ...options.durabilityHooks },
    stateDirectoryHooks: { ...testStateDirectoryHooks, ...options.stateDirectoryHooks },
  });
}

describe("JsonlThreadJournal", () => {
  it("appends records as JSONL and replays them on construction", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const factory = createRecordFactory();
    const journal = openJournal(file);
    const created = factory.record({ type: "thread.created", configRevision: "config-1" });
    const queued = factory.record({ type: "turn.queued", turnId: "turn-1" as never });
    expect(journal.append(created)).toEqual({ recordSequence: 1 });
    expect(journal.barrier({ throughRecordSequence: 1 })).toEqual({ highestDurableRecordSequence: 1 });
    expect(journal.append(queued)).toEqual({ recordSequence: 2 });
    expect(journal.barrier({ throughRecordSequence: 2 })).toEqual({ highestDurableRecordSequence: 2 });

    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
    expect(openJournal(file).readAll()).toHaveLength(2);
  });

  it.each(["modelItem.appended", "turn.steerQueued"] as const)("rejects %s image fields on append before writing legacy JSONL", (type) => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    try {
      const file = path.join(dir, "thread.jsonl");
      const factory = createRecordFactory();
      const journal = openJournal(file);
      const created = factory.record({ type: "thread.created", configRevision: "config-1" });
      const queued = factory.record({ type: "turn.queued", turnId: turnId("turn-1") });
      journal.append(created);
      journal.append(queued);
      const item = {
        itemType: "user_message" as const, itemId: modelItemId("image-1"), threadId: FIXTURE_THREAD_ID, turnId: turnId("turn-1"), text: "Describe", images: [],
      };
      const image = factory.record(type === "turn.steerQueued" ? { type, turnId: item.turnId, item } : { type, item });
      expect(() => replayThread([created, queued, image])).not.toThrow();
      expect(() => journal.append(image)).toThrow("JSONL journal append failed");
      expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(created)}\n${JSON.stringify(queued)}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["modelItem.appended", "turn.steerQueued"] as const)("rejects %s image fields on read before truncating the legacy tail", (type) => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    try {
      const file = path.join(dir, "thread.jsonl");
      const factory = createRecordFactory();
      const created = factory.record({ type: "thread.created", configRevision: "config-1" });
      const queued = factory.record({ type: "turn.queued", turnId: turnId("turn-1") });
      const item = {
        itemType: "user_message" as const, itemId: modelItemId("image-1"), threadId: FIXTURE_THREAD_ID, turnId: turnId("turn-1"), text: "Describe", images: [],
      };
      const image = factory.record(type === "turn.steerQueued" ? { type, turnId: item.turnId, item } : { type, item });
      expect(() => replayThread([created, queued, image])).not.toThrow();
      const bytes = `${JSON.stringify(created)}\n${JSON.stringify(queued)}\n${JSON.stringify(image)}\n{partial`;
      writeFileSync(file, bytes, { mode: 0o600 });
      expect(() => openJournal(file)).toThrow(expect.objectContaining({
        message: "JSONL journal failed to load",
        cause: expect.objectContaining({ message: "Legacy JSONL journals do not support image input" }),
      }));
      expect(readFileSync(file, "utf8")).toBe(bytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects duplicate command IDs and keeps existing records", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const factory = createRecordFactory();
    const journal = openJournal(file);
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    journal.append(first);

    expect(() =>
      journal.append({
        ...factory.record({ type: "thread.archived" }),
        causationId: first.causationId,
      }),
    ).toThrow(/Duplicate commandId/);
    expect(journal.readAll()).toEqual([first]);
  });

  it("turns invalid barrier requests into sticky terminal failures", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const journal = openJournal(file);

    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow(
      "JSONL journal barrier exceeds appended records",
    );
    expect(() => journal.readAll()).toThrow("JSONL journal barrier exceeds appended records");
  });

  it("fails closed when the create-time parent directory sync fails", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const journal = openJournal(file, {
      durabilityHooks: {
        syncDirectory() {
          throw new Error("directory sync failed");
        },
      },
    });
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });

    // Barrier is a file-level sync; the directory is only touched when the
    // journal file is created (ADR-0031 §2/§6).
    expect(() => journal.append(record)).toThrow("JSONL journal append failed");
    expect(() => journal.readAll()).toThrow("JSONL journal append failed");
    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow("JSONL journal append failed");
  });

  it("recovers by truncating an unterminated tail after the maximum valid prefix", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const second = factory.record({ type: "turn.queued", turnId: "turn-1" as never });
    const third = factory.record({ type: "thread.archived" });
    writeFileSync(file, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n${JSON.stringify(third).slice(0, 12)}`, { mode: 0o600 });

    const journal = openJournal(file);

    expect(journal.readAll()).toEqual([first, second]);
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
    expect(journal.append(third)).toEqual({ recordSequence: 3 });
  });

  it("fails closed on complete corrupted trailing lines", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const first = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    writeFileSync(file, `${JSON.stringify(first)}\nnot-json\n`);

    expect(() => openJournal(file)).toThrow("JSONL journal failed to load");
  });

  it("fails closed on corrupted middle lines", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const third = factory.record({ type: "thread.archived" });
    writeFileSync(file, `${JSON.stringify(first)}\nnot-json\n${JSON.stringify(third)}\n`);

    expect(() => openJournal(file)).toThrow("JSONL journal failed to load");
  });

  it("fails closed on sequence gaps during recovery", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const first = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    const gap = { ...createRecordFactory().record({ type: "thread.archived" }), recordSequence: 3 };
    writeFileSync(file, `${JSON.stringify(first)}\n${JSON.stringify(gap)}\n`);

    expect(() => openJournal(file)).toThrow("JSONL journal failed to load");
  });

  it("fails closed on corrupted journal contents", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    writeFileSync(file, '{"not":"a valid thread record"}\nnot-json\n');

    expect(() => openJournal(file)).toThrow(
      "JSONL journal failed to load",
    );
  });

  it("rejects journal symlinks on load and during operations", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const target = path.join(dir, "target.jsonl");
    const link = path.join(dir, "thread.jsonl");
    writeFileSync(target, "");
    symlinkSync(target, link);

    expect(() => openJournal(link)).toThrow("JSONL journal failed to load");

    rmSync(link);
    const journal = openJournal(link);
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    writeFileSync(target, "");
    symlinkSync(target, link);

    expect(() => journal.append(record)).toThrow("JSONL journal append failed");
    expect(() => journal.readAll()).toThrow("JSONL journal append failed");
  });

  it("rejects journal symlinks before barrier and keeps terminal failure sticky", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const target = path.join(dir, "target.jsonl");
    const journal = openJournal(file);
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    journal.append(record);
    rmSync(file);
    writeFileSync(target, "");
    symlinkSync(target, file);

    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow("JSONL journal barrier failed");
    expect(() => journal.readAll()).toThrow("JSONL journal barrier failed");
  });

  it("shares exact credential rules without redacting token metadata", () => {
    const value = { estimatedTokens: 42, tokenCount: 5, secretName: "name", cookieMode: "none", nested: { accessToken: "SECRET", api_key: "SECRET", password: "SECRET" } };
    expect(redactCredentialFields(value)).toEqual({
      ...value, nested: { accessToken: "[REDACTED]", api_key: "[REDACTED]", password: "[REDACTED]" },
    });
    expect(isCredentialFieldName("OPENAI_API_KEY")).toBe(true);
    expect(() => assertNoCredentialFields(value)).toThrow(/credential/);
    expect(() => assertNoCredentialFields(redactCredentialFields(value), "stored", true)).not.toThrow();
  });

  it("persists sampling snapshots unchanged and replays their integer token estimates", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-snapshot-"));
    try {
      const file = path.join(dir, "thread.jsonl");
      const factory = createRecordFactory();
      const turn = turnId("turn-1");
      const step = samplingStepId("step-1");
      const snapshot = createStepSnapshotInput({ stepId: step });
      const records = [
        factory.record({ type: "thread.created", configRevision: "config-1" }),
        factory.record({ type: "turn.queued", turnId: turn }),
        factory.record({ type: "turn.phaseChanged", turnId: turn, from: "queued", to: "preparing" }),
        factory.record({ type: "turn.phaseChanged", turnId: turn, from: "preparing", to: "sampling" }),
        factory.record({ type: "samplingStep.started", turnId: turn, stepId: step, ordinal: 1, snapshot, consumedSteerItemIds: [] }),
      ];
      const journal = openJournal(file);
      records.forEach((record) => journal.append(record));
      journal.barrier({ throughRecordSequence: records.length });
      const reopened = openJournal(file);
      expect(reopened.readAll()).toEqual(journal.readAll());
      expect(replayThread(reopened.readAll()).samplingSteps[0]?.snapshot.context.estimatedTokens).toBe(42);
      expect(readFileSync(file, "utf8")).not.toContain("[REDACTED]");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects unprocessed credentials inside serialized tool arguments before writing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-credentials-"));
    try {
      const file = path.join(dir, "thread.jsonl");
      const factory = createRecordFactory();
      const journal = openJournal(file);
      journal.append(factory.record({ type: "thread.created", configRevision: "config-1" }));
      const secretArguments = { nested: { apiKey: "DO_NOT_PERSIST" } };
      const record = factory.record({ type: "modelItem.appended", item: {
        itemType: "tool_call", itemId: modelItemId("item-1"), threadId: FIXTURE_THREAD_ID,
        turnId: turnId("turn-1"), stepId: samplingStepId("step-1"), callId: toolCallId("call-1"),
        callIndex: 0, name: "read_file", argumentsJson: JSON.stringify(secretArguments),
        argumentsHash: hashCanonicalJson(secretArguments), providerItemId: "provider-item-1",
        providerCallId: "provider-call-1", providerOutputIndex: 0,
      } });
      expect(() => journal.append(record)).toThrow("JSONL journal append failed");
      expect(readFileSync(file, "utf8")).not.toContain("DO_NOT_PERSIST");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("state directory helpers", () => {
  it("creates a private state directory and rejects symlinks", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const state = path.join(parent, "state");
    expect(ensureStateDirectory(state, testStateDirectoryHooks).path).toBe(state);

    const link = path.join(parent, "link");
    symlinkSync(state, link);
    expect(() => ensureStateDirectory(link, testStateDirectoryHooks)).toThrow(/symlink/);
  });

  it("invokes the Windows ACL hook instead of Unix mode checks", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const state = path.join(parent, "state");
    let aclPath = "";

    expect(
      ensureStateDirectory(state, {
        platform: "win32",
        syncDirectory() {},
        ensureWindowsAcl: (target) => {
          aclPath = target;
        },
      }),
    ).toEqual({ path: state, mode: null });
    expect(aclPath).toBe(state);
  });

  it("rejects symlink thread roots and does not delete through them", () => {
    const state = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-outside-"));
    rmSync(path.join(state, "threads"), { recursive: true, force: true });
    symlinkSync(outside, path.join(state, "threads"), "dir");
    mkdirSync(path.join(outside, "thread-1"));
    writeFileSync(path.join(outside, "thread-1", "marker"), "keep");

    expect(() => ensureThreadDirectory(state, "thread-1", testStateDirectoryHooks)).toThrow("Thread root must not be a symlink");
    expect(() => pruneThreadDirectories(state, 0, testStateDirectoryHooks)).toThrow("Thread root must not be a symlink");
    expect(() => deleteThreadDirectory(state, "thread-1", testStateDirectoryHooks)).toThrow("Thread root must not be a symlink");
    expect(existsSync(path.join(outside, "thread-1", "marker"))).toBe(true);
  });

  it("rejects unsafe thread directory names", () => {
    const state = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    expect(() => ensureThreadDirectory(state, "..", testStateDirectoryHooks)).toThrow("Thread ID cannot be represented");
    expect(() => deleteThreadDirectory(state, "..", testStateDirectoryHooks)).toThrow("Thread ID cannot be represented");
    expect(() => threadJournalPath(state, "..")).toThrow("Thread ID cannot be represented");
    expect(existsSync(state)).toBe(true);
  });

  it("rejects symlink thread directories", () => {
    const state = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-outside-"));
    ensureThreadDirectory(state, "existing", testStateDirectoryHooks);
    symlinkSync(outside, path.join(state, "threads", "thread-1"), "dir");

    expect(() => ensureThreadDirectory(state, "thread-1", testStateDirectoryHooks)).toThrow("Thread directory must not be a symlink");
  });

  it("creates, prunes, and deletes per-thread state directories", () => {
    const state = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const first = ensureThreadDirectory(state, "thread-1", testStateDirectoryHooks);
    const second = ensureThreadDirectory(state, "thread-2", testStateDirectoryHooks);
    writeFileSync(path.join(first, "marker"), "old");
    writeFileSync(path.join(second, "marker"), "new");

    expect(threadJournalPath(state, "thread-1")).toBe(path.join(first, "journal.jsonl"));
    expect(pruneThreadDirectories(state, 1, testStateDirectoryHooks)).toEqual(["thread-1"]);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);

    deleteThreadDirectory(state, "thread-2", testStateDirectoryHooks);
    expect(existsSync(second)).toBe(false);
  });
});
