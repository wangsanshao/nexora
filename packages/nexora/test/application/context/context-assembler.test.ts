import { describe, expect, it, vi } from "vitest";

import {
  USER_RULE_FRAGMENT_KEY,
  USER_RULE_FRAGMENT_PRIORITY,
  assembleContextFragments,
  type UserRuleFileReader,
} from "../../../src/application/context/context-assembler.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";
import { nullLogger } from "../../../src/ports/logger.js";

const ok = (content: string): ReturnType<UserRuleFileReader> => ({ ok: true, content, bytes: Buffer.byteLength(content, "utf8") });
const missing: ReturnType<UserRuleFileReader> = { ok: false, reason: "missing" };

describe("ContextAssembler (ADR-0051)", () => {
  it("injects the rule fragment with the agreed key, role, priority, content and hash", () => {
    const content = "# rules\nBe careful.\n";
    const fragments = assembleContextFragments({ homeDirectory: "/home/u", readRuleFile: () => ok(content) });
    expect(fragments).toEqual([{
      key: USER_RULE_FRAGMENT_KEY,
      role: "system",
      priority: USER_RULE_FRAGMENT_PRIORITY,
      content,
      contentHash: hashText(content),
    }]);
  });

  it("places the rule priority strictly below the compaction summary band", () => {
    expect(USER_RULE_FRAGMENT_PRIORITY).toBeLessThan(COMPACTION_SUMMARY_FRAGMENT_PRIORITY);
    expect(USER_RULE_FRAGMENT_PRIORITY).toBeGreaterThan(0);
  });

  it("normalizes content to NFC before hashing and storing", () => {
    // U+0065 + U+0301 (combining acute) vs U+00E9 (é): different code points, same NFC.
    const decomposed = "e\u0301 rule";
    const fragments = assembleContextFragments({ homeDirectory: "/home/u", readRuleFile: () => ok(decomposed) });
    expect(fragments[0]!.content).toBe("é rule");
    expect(fragments[0]!.contentHash).toBe(hashText("é rule"));
  });

  it("does not read or inject when no home is configured", () => {
    const read = vi.fn<() => ReturnType<UserRuleFileReader>>(() => ok("x"));
    expect(assembleContextFragments({ readRuleFile: read })).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it("injects nothing when the file is missing", () => {
    expect(assembleContextFragments({ homeDirectory: "/home/u", readRuleFile: () => missing, logger: nullLogger })).toEqual([]);
  });

  it("injects nothing for an empty file", () => {
    expect(assembleContextFragments({ homeDirectory: "/home/u", readRuleFile: () => ok("") })).toEqual([]);
  });

  it("injects nothing and logs a reason when the read fails or is over the limit", () => {
    const warn = vi.fn();
    const logger = { ...nullLogger, warn };
    for (const reason of ["too_large", "not_utf8", "unreadable"] as const) {
      expect(assembleContextFragments({ homeDirectory: "/home/u", readRuleFile: () => ({ ok: false, reason }), logger })).toEqual([]);
    }
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls.map((call) => call[1]!.reason)).toEqual(["too_large", "not_utf8", "unreadable"]);
    // The log carries only the reason, never content or a path.
    expect(JSON.stringify(warn.mock.calls)).not.toContain("/home/u");
  });

  it("returns a frozen snapshot that does not alias the reader result", () => {
    const fragments = assembleContextFragments({ homeDirectory: "/home/u", readRuleFile: () => ok("frozen") });
    expect(Object.isFrozen(fragments)).toBe(true);
    expect(Object.isFrozen(fragments[0])).toBe(true);
  });
});
