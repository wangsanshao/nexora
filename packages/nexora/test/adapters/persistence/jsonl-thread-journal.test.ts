import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { JsonlThreadJournal, redactKnownCredentials } from "../../../src/adapters/persistence/jsonl-thread-journal.js";
import {
  deleteThreadDirectory,
  ensureStateDirectory,
  ensureThreadDirectory,
  pruneThreadDirectories,
  threadJournalPath,
} from "../../../src/adapters/persistence/state-directory.js";
import { threadId } from "../../../src/domain/model.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "../../domain/record-fixture.js";

describe("JsonlThreadJournal", () => {
  it("appends records as JSONL and replays them on construction", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const factory = createRecordFactory();
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, file);
    const created = factory.record({ type: "thread.created", configRevision: "config-1" });
    const queued = factory.record({ type: "turn.queued", turnId: "turn-1" as never });
    expect(journal.append(created)).toEqual({ recordSequence: 1 });
    expect(journal.barrier({ throughRecordSequence: 1 })).toEqual({ highestDurableRecordSequence: 1 });
    expect(journal.append(queued)).toEqual({ recordSequence: 2 });
    expect(journal.barrier({ throughRecordSequence: 2 })).toEqual({ highestDurableRecordSequence: 2 });

    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
    expect(new JsonlThreadJournal(FIXTURE_THREAD_ID, file).readAll()).toHaveLength(2);
  });

  it("rejects duplicate command IDs and keeps existing records", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const factory = createRecordFactory();
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, file);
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
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, file);

    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow(
      "JSONL journal barrier exceeds appended records",
    );
    expect(() => journal.readAll()).toThrow("JSONL journal barrier exceeds appended records");
  });

  it("fails closed when parent directory sync fails during barrier", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, file, {
      durabilityHooks: {
        syncDirectory() {
          throw new Error("directory sync failed");
        },
      },
    });
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    journal.append(record);

    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow("JSONL journal barrier failed");
    expect(() => journal.readAll()).toThrow("JSONL journal barrier failed");
    expect(() => journal.append(createRecordFactory().record({ type: "thread.archived" }))).toThrow("JSONL journal barrier failed");
  });

  it("recovers by truncating an unterminated tail after the maximum valid prefix", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const second = factory.record({ type: "turn.queued", turnId: "turn-1" as never });
    const third = factory.record({ type: "thread.archived" });
    writeFileSync(file, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n${JSON.stringify(third).slice(0, 12)}`);

    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, file);

    expect(journal.readAll()).toEqual([first, second]);
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
    expect(journal.append(third)).toEqual({ recordSequence: 3 });
  });

  it("fails closed on complete corrupted trailing lines", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const first = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    writeFileSync(file, `${JSON.stringify(first)}\nnot-json\n`);

    expect(() => new JsonlThreadJournal(FIXTURE_THREAD_ID, file)).toThrow("JSONL journal failed to load");
  });

  it("fails closed on corrupted middle lines", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const factory = createRecordFactory();
    const first = factory.record({ type: "thread.created", configRevision: "config-1" });
    const third = factory.record({ type: "thread.archived" });
    writeFileSync(file, `${JSON.stringify(first)}\nnot-json\n${JSON.stringify(third)}\n`);

    expect(() => new JsonlThreadJournal(FIXTURE_THREAD_ID, file)).toThrow("JSONL journal failed to load");
  });

  it("fails closed on sequence gaps during recovery", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    const first = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    const gap = { ...createRecordFactory().record({ type: "thread.archived" }), recordSequence: 3 };
    writeFileSync(file, `${JSON.stringify(first)}\n${JSON.stringify(gap)}\n`);

    expect(() => new JsonlThreadJournal(FIXTURE_THREAD_ID, file)).toThrow("JSONL journal failed to load");
  });

  it("fails closed on corrupted journal contents", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const file = path.join(dir, "thread.jsonl");
    writeFileSync(file, '{"not":"a valid thread record"}\nnot-json\n');

    expect(() => new JsonlThreadJournal(FIXTURE_THREAD_ID, file)).toThrow(
      "JSONL journal failed to load",
    );
  });

  it("rejects journal symlinks on load and during operations", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexora-jsonl-"));
    const target = path.join(dir, "target.jsonl");
    const link = path.join(dir, "thread.jsonl");
    writeFileSync(target, "");
    symlinkSync(target, link);

    expect(() => new JsonlThreadJournal(FIXTURE_THREAD_ID, link)).toThrow("JSONL journal failed to load");

    rmSync(link);
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, link);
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
    const journal = new JsonlThreadJournal(FIXTURE_THREAD_ID, file);
    const record = createRecordFactory().record({ type: "thread.created", configRevision: "config-1" });
    journal.append(record);
    rmSync(file);
    writeFileSync(target, "");
    symlinkSync(target, file);

    expect(() => journal.barrier({ throughRecordSequence: 1 })).toThrow("JSONL journal barrier failed");
    expect(() => journal.readAll()).toThrow("JSONL journal barrier failed");
  });

  it("redacts known credential fields before writing", () => {
    expect(
      redactKnownCredentials({ keep: "visible", nested: { accessToken: "SECRET", password: "SECRET" } }),
    ).toEqual({ keep: "visible", nested: { accessToken: "[REDACTED]", password: "[REDACTED]" } });
  });
});

describe("state directory helpers", () => {
  it("creates a private state directory and rejects symlinks", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const state = path.join(parent, "state");
    expect(ensureStateDirectory(state).path).toBe(state);

    const link = path.join(parent, "link");
    symlinkSync(state, link);
    expect(() => ensureStateDirectory(link)).toThrow("State directory must not be a symlink");
  });

  it("invokes the Windows ACL hook instead of Unix mode checks", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const state = path.join(parent, "state");
    let aclPath = "";

    expect(
      ensureStateDirectory(state, {
        platform: "win32",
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

    expect(() => ensureThreadDirectory(state, "thread-1")).toThrow("Thread root must not be a symlink");
    expect(() => pruneThreadDirectories(state, 0)).toThrow("Thread root must not be a symlink");
    expect(() => deleteThreadDirectory(state, "thread-1")).toThrow("Thread root must not be a symlink");
    expect(existsSync(path.join(outside, "thread-1", "marker"))).toBe(true);
  });

  it("rejects unsafe thread directory names", () => {
    const state = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    expect(() => ensureThreadDirectory(state, "..")).toThrow("Thread ID cannot be represented");
    expect(() => deleteThreadDirectory(state, "..")).toThrow("Thread ID cannot be represented");
    expect(() => threadJournalPath(state, "..")).toThrow("Thread ID cannot be represented");
    expect(existsSync(state)).toBe(true);
  });

  it("rejects symlink thread directories", () => {
    const state = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-outside-"));
    ensureThreadDirectory(state, "existing");
    symlinkSync(outside, path.join(state, "threads", "thread-1"), "dir");

    expect(() => ensureThreadDirectory(state, "thread-1")).toThrow("Thread directory must not be a symlink");
  });

  it("creates, prunes, and deletes per-thread state directories", () => {
    const state = mkdtempSync(path.join(tmpdir(), "nexora-state-"));
    const first = ensureThreadDirectory(state, "thread-1");
    const second = ensureThreadDirectory(state, "thread-2");
    writeFileSync(path.join(first, "marker"), "old");
    writeFileSync(path.join(second, "marker"), "new");

    expect(threadJournalPath(state, "thread-1")).toBe(path.join(first, "journal.jsonl"));
    expect(pruneThreadDirectories(state, 1)).toEqual(["thread-1"]);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);

    deleteThreadDirectory(state, "thread-2");
    expect(existsSync(second)).toBe(false);
  });
});
