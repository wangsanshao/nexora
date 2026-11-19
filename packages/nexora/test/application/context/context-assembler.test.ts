import { describe, expect, it, vi } from "vitest";

import {
  RULES_DIRECTORY_FRAGMENT_PRIORITY,
  USER_RULE_FRAGMENT_KEY,
  USER_RULE_FRAGMENT_PRIORITY,
  assembleContextFragments,
  rulesDirectoryFragmentKey,
  type UserRuleDirectoryReader,
  type UserRuleFileReader,
} from "../../../src/application/context/context-assembler.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";
import { nullLogger } from "../../../src/ports/logger.js";

const ok = (content: string): ReturnType<UserRuleFileReader> => ({ ok: true, content, bytes: Buffer.byteLength(content, "utf8") });
const missing: ReturnType<UserRuleFileReader> = { ok: false, reason: "missing" };
const noDirectory: ReturnType<UserRuleDirectoryReader> = { entries: [], skipped: [] };

describe("ContextAssembler (ADR-0051)", () => {
  it("injects the project-instructions fragment with the agreed key, role, priority, content and hash", () => {
    const content = "# rules\nBe careful.\n";
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => ok(content),
      readRuleDirectory: () => noDirectory,
    });
    expect(fragments).toEqual([{
      key: USER_RULE_FRAGMENT_KEY,
      role: "system",
      priority: USER_RULE_FRAGMENT_PRIORITY,
      content,
      contentHash: hashText(content),
    }]);
  });

  it("injects each rules-directory entry with key rule:user:<filename>, role system and priority 90", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      readRuleDirectory: () => ({
        entries: [
          { name: "code-style.md", content: "be concise", bytes: 10 },
          { name: "security.md", content: "no secrets", bytes: 9 },
        ],
        skipped: [],
      }),
    });
    expect(fragments).toEqual([
      {
        key: rulesDirectoryFragmentKey("code-style.md"),
        role: "system",
        priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
        content: "be concise",
        contentHash: hashText("be concise"),
      },
      {
        key: rulesDirectoryFragmentKey("security.md"),
        role: "system",
        priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
        content: "no secrets",
        contentHash: hashText("no secrets"),
      },
    ]);
    expect(rulesDirectoryFragmentKey("code-style.md")).toBe("rule:user:code-style.md");
  });

  it("orders rules directory fragments before the AGENTS.md instructions", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => ok("INSTRUCTIONS"),
      readRuleDirectory: () => ({
        entries: [{ name: "a.md", content: "RULE A", bytes: 6 }],
        skipped: [],
      }),
    });
    expect(fragments.map((fragment) => fragment.key)).toEqual([
      "rule:user:a.md",
      USER_RULE_FRAGMENT_KEY,
    ]);
    expect(fragments[0]!.priority).toBeLessThan(fragments[1]!.priority);
  });

  it("keeps the priority bands strictly ordered: rules < AGENTS.md < compaction summary", () => {
    expect(RULES_DIRECTORY_FRAGMENT_PRIORITY).toBeLessThan(USER_RULE_FRAGMENT_PRIORITY);
    expect(USER_RULE_FRAGMENT_PRIORITY).toBeLessThan(COMPACTION_SUMMARY_FRAGMENT_PRIORITY);
    expect(RULES_DIRECTORY_FRAGMENT_PRIORITY).toBeGreaterThan(0);
  });

  it("normalizes each rules entry to NFC before hashing and storing", () => {
    const decomposed = "e\u0301 rule";
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      readRuleDirectory: () => ({ entries: [{ name: "a.md", content: decomposed, bytes: 0 }], skipped: [] }),
    });
    expect(fragments[0]!.content).toBe("é rule");
    expect(fragments[0]!.contentHash).toBe(hashText("é rule"));
  });

  it("skips an empty rules entry", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      readRuleDirectory: () => ({
        entries: [
          { name: "empty.md", content: "", bytes: 0 },
          { name: "real.md", content: "content", bytes: 7 },
        ],
        skipped: [],
      }),
    });
    expect(fragments.map((fragment) => fragment.key)).toEqual(["rule:user:real.md"]);
  });

  it("does not read or inject when no home is configured", () => {
    const readFile = vi.fn<() => ReturnType<UserRuleFileReader>>(() => ok("x"));
    const readDirectory = vi.fn<() => ReturnType<UserRuleDirectoryReader>>(() => noDirectory);
    expect(assembleContextFragments({ readRuleFile: readFile, readRuleDirectory: readDirectory })).toEqual([]);
    expect(readFile).not.toHaveBeenCalled();
    expect(readDirectory).not.toHaveBeenCalled();
  });

  it("injects nothing when both the directory and the file are missing", () => {
    expect(assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      readRuleDirectory: () => noDirectory,
      logger: nullLogger,
    })).toEqual([]);
  });

  it("injects nothing for an empty file", () => {
    expect(assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => ok(""),
      readRuleDirectory: () => noDirectory,
    })).toEqual([]);
  });

  it("injects nothing and logs a reason when the read fails or is over the limit", () => {
    const warn = vi.fn();
    const logger = { ...nullLogger, warn };
    for (const reason of ["too_large", "not_utf8", "unreadable"] as const) {
      expect(assembleContextFragments({
        homeDirectory: "/home/u",
        readRuleFile: () => ({ ok: false, reason }),
        readRuleDirectory: () => noDirectory,
        logger,
      })).toEqual([]);
    }
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls.map((call) => call[1]!.reason)).toEqual(["too_large", "not_utf8", "unreadable"]);
    // The log carries only the reason, never content or a path.
    expect(JSON.stringify(warn.mock.calls)).not.toContain("/home/u");
  });

  it("logs each directory skip reason without a path or content", () => {
    const warn = vi.fn();
    const logger = { ...nullLogger, warn };
    assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      readRuleDirectory: () => ({ entries: [], skipped: ["too_large", "not_utf8", "too_many_files"] }),
      logger,
    });
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls.map((call) => call[1]!.reason)).toEqual(["too_large", "not_utf8", "too_many_files"]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("/home/u");
  });

  it("returns a frozen snapshot that does not alias the reader result", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => ok("frozen"),
      readRuleDirectory: () => ({ entries: [{ name: "a.md", content: "frozen", bytes: 6 }], skipped: [] }),
    });
    expect(Object.isFrozen(fragments)).toBe(true);
    for (const fragment of fragments) expect(Object.isFrozen(fragment)).toBe(true);
  });
});
