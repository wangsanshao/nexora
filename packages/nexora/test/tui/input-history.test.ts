import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_INPUT_HISTORY_MAX_ENTRIES,
  DEFAULT_INPUT_HISTORY_MAX_ENTRY_CHARS,
  INPUT_HISTORY_FILE_VERSION,
  InputHistoryStore,
  MAX_INPUT_HISTORY_FILE_BYTES,
} from "../../src/tui/input-history.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "nexora-input-history-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe("defaults and options", () => {
  it("exposes the documented defaults", () => {
    expect(DEFAULT_INPUT_HISTORY_MAX_ENTRIES).toBe(100);
    expect(DEFAULT_INPUT_HISTORY_MAX_ENTRY_CHARS).toBe(32_768);
    expect(INPUT_HISTORY_FILE_VERSION).toBe(1);
  });

  it("keeps at most 100 entries by default and drops oldest first", () => {
    const store = new InputHistoryStore();
    for (let i = 0; i < 105; i += 1) store.record(`entry-${i}`);
    const entries = store.entries();
    expect(entries).toHaveLength(100);
    expect(entries[0]).toBe("entry-5");
    expect(entries[99]).toBe("entry-104");
  });

  it("truncates to the default maxEntryChars", () => {
    const store = new InputHistoryStore();
    store.record("a".repeat(DEFAULT_INPUT_HISTORY_MAX_ENTRY_CHARS + 10));
    expect(store.entries()[0]).toHaveLength(DEFAULT_INPUT_HISTORY_MAX_ENTRY_CHARS);
  });

  it("honors custom limits", () => {
    const store = new InputHistoryStore({ maxEntries: 2, maxEntryChars: 4 });
    store.record("123456");
    store.record("abcdef");
    store.record("xyz");
    expect(store.entries()).toEqual(["abcd", "xyz"]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxEntries=%s with RangeError",
    (maxEntries) => {
      expect(() => new InputHistoryStore({ maxEntries })).toThrow(RangeError);
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxEntryChars=%s with RangeError",
    (maxEntryChars) => {
      expect(() => new InputHistoryStore({ maxEntryChars })).toThrow(RangeError);
    },
  );
});

describe("record semantics", () => {
  it("trims input and ignores blank entries", () => {
    const store = new InputHistoryStore();
    store.record("  hello  ");
    store.record("");
    store.record("   \n\t  ");
    expect(store.entries()).toEqual(["hello"]);
  });

  it("dedupes only consecutive duplicates", () => {
    const store = new InputHistoryStore();
    store.record("a");
    store.record("a");
    store.record("b");
    store.record("a");
    store.record("a");
    expect(store.entries()).toEqual(["a", "b", "a"]);
  });

  it("dedupes after trimming and truncation", () => {
    const store = new InputHistoryStore({ maxEntryChars: 3 });
    store.record("abcdef");
    store.record("  abcXYZ  ");
    expect(store.entries()).toEqual(["abc"]);
  });

  it("returns a snapshot that cannot mutate internal state", () => {
    const store = new InputHistoryStore();
    store.record("one");
    const snapshot = store.entries() as string[];
    snapshot.push("tampered");
    expect(store.entries()).toEqual(["one"]);
  });
});

describe("persistence", () => {
  it("round-trips entries newest-last through the JSON file", () => {
    const filePath = path.join(directory, "history.json");
    const first = new InputHistoryStore({ filePath, maxEntries: 5 });
    first.record("first");
    first.record("second");
    first.record("third");

    const onDisk = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    expect(onDisk).toEqual({ version: 1, entries: ["first", "second", "third"] });

    const reloaded = new InputHistoryStore({ filePath, maxEntries: 5 });
    expect(reloaded.entries()).toEqual(["first", "second", "third"]);
    reloaded.record("fourth");
    expect(new InputHistoryStore({ filePath }).entries()).toEqual([
      "first",
      "second",
      "third",
      "fourth",
    ]);
  });

  it("loads existing entries and enforces current limits", () => {
    const filePath = path.join(directory, "history.json");
    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, entries: ["  a  ", "", "a", "bbbb", "c"] }),
    );
    const store = new InputHistoryStore({ filePath, maxEntries: 2, maxEntryChars: 2 });
    expect(store.entries()).toEqual(["bb", "c"]);
  });

  it("degrades to empty history when the file is missing", () => {
    const filePath = path.join(directory, "absent.json");
    const store = new InputHistoryStore({ filePath });
    expect(store.entries()).toEqual([]);
    store.record("works");
    expect(store.entries()).toEqual(["works"]);
  });

  it.each([
    ["corrupt JSON", "{ not json"],
    ["empty file", ""],
    ["wrong version", JSON.stringify({ version: 2, entries: ["a"] })],
    ["missing entries", JSON.stringify({ version: 1 })],
    ["non-array entries", JSON.stringify({ version: 1, entries: "a" })],
    ["non-string entry", JSON.stringify({ version: 1, entries: ["a", 42] })],
    ["non-object root", JSON.stringify(["a"])],
  ])("degrades to empty history for %s", (_label, content) => {
    const filePath = path.join(directory, "history.json");
    writeFileSync(filePath, content);
    const store = new InputHistoryStore({ filePath });
    expect(store.entries()).toEqual([]);
  });

  it("ignores files larger than the read byte cap", () => {
    const filePath = path.join(directory, "oversized.json");
    const prefix = Buffer.from(JSON.stringify({ version: 1, entries: ["small"] }), "utf8");
    const padding = Buffer.alloc(MAX_INPUT_HISTORY_FILE_BYTES + 1 - prefix.length, 0x20);
    writeFileSync(filePath, Buffer.concat([prefix, padding]));
    expect(statSync(filePath).size).toBe(MAX_INPUT_HISTORY_FILE_BYTES + 1);
    const store = new InputHistoryStore({ filePath });
    expect(store.entries()).toEqual([]);
  });

  it("treats a directory path as empty history and does not throw on write", () => {
    const directoryPath = path.join(directory, "as-directory");
    mkdirSync(directoryPath);
    const store = new InputHistoryStore({ filePath: directoryPath });
    expect(store.entries()).toEqual([]);
    expect(() => store.record("still in memory")).not.toThrow();
    expect(store.entries()).toEqual(["still in memory"]);
  });

  it("swallows write failures without affecting memory state", () => {
    const filePath = path.join(directory, "missing-parent", "history.json");
    const store = new InputHistoryStore({ filePath });
    expect(() => store.record("kept")).not.toThrow();
    expect(store.entries()).toEqual(["kept"]);
    expect(() => store.record("again")).not.toThrow();
    expect(store.entries()).toEqual(["kept", "again"]);
  });

  it.skipIf(process.platform === "win32")("creates the history file with mode 0600", () => {
    const filePath = path.join(directory, "history.json");
    const store = new InputHistoryStore({ filePath });
    store.record("secret-ish");
    expect(statSync(filePath).mode & 0o777).toBe(0o600);

    // Replacing a wider-permission file still ends at 0600.
    writeFileSync(filePath, JSON.stringify({ version: 1, entries: ["old"] }), { mode: 0o644 });
    const second = new InputHistoryStore({ filePath });
    second.record("new");
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });
});
