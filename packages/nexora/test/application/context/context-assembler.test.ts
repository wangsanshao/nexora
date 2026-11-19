import { describe, expect, it, vi } from "vitest";

import {
  USER_RULE_FRAGMENT_KEY,
  USER_RULE_FRAGMENT_PRIORITY,
  assembleContextFragments,
  type SkillDiscoverer,
  type UserRuleFileReader,
} from "../../../src/application/context/context-assembler.js";
import {
  SKILL_CATALOG_FRAGMENT_KEY,
  SKILL_CATALOG_FRAGMENT_PRIORITY,
  SKILL_EXPLICIT_FRAGMENT_PRIORITY,
  skillExplicitFragmentKey,
  type DiscoveredSkill,
} from "../../../src/application/context/skill.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";
import { nullLogger } from "../../../src/ports/logger.js";

const ok = (content: string): ReturnType<UserRuleFileReader> => ({ ok: true, content, bytes: Buffer.byteLength(content, "utf8") });
const missing: ReturnType<UserRuleFileReader> = { ok: false, reason: "missing" };
const skillEntry = (name: string, description: string, body = "body"): DiscoveredSkill => ({ name, description, body });
const skillScan = (skills: readonly DiscoveredSkill[] = []): ReturnType<SkillDiscoverer> => ({ skills, skipped: [] });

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

describe("ContextAssembler skills (ADR-0052)", () => {
  it("injects the catalog fragment with the agreed key, role, priority and content", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverSkills: () => skillScan([skillEntry("deploy", "Deploy it")]),
    });
    const content = "## Skills\n- deploy: Deploy it\n";
    expect(fragments).toEqual([{
      key: SKILL_CATALOG_FRAGMENT_KEY,
      role: "system",
      priority: SKILL_CATALOG_FRAGMENT_PRIORITY,
      content,
      contentHash: hashText(content),
    }]);
  });

  it("injects an explicit skill fragment when the prompt mentions $name", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      prompt: "run $deploy now",
      discoverSkills: () => skillScan([skillEntry("deploy", "Deploy it", "DO THE DEPLOY")]),
    });
    const content = "<skill>\nDO THE DEPLOY\n</skill>";
    expect(fragments).toContainEqual({
      key: skillExplicitFragmentKey("deploy"),
      role: "system",
      priority: SKILL_EXPLICIT_FRAGMENT_PRIORITY,
      content,
      contentHash: hashText(content),
    });
    // The catalog is also present because the skill exists.
    expect(fragments.some((fragment) => fragment.key === SKILL_CATALOG_FRAGMENT_KEY)).toBe(true);
  });

  it("orders rule, catalog and explicit skill fragments by their priority bands", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => ok("RULE"),
      prompt: "use $deploy",
      discoverSkills: () => skillScan([skillEntry("deploy", "Deploy it", "BODY")]),
    });
    expect(fragments.map((fragment) => fragment.key)).toEqual([
      USER_RULE_FRAGMENT_KEY,
      SKILL_CATALOG_FRAGMENT_KEY,
      skillExplicitFragmentKey("deploy"),
    ]);
    expect(fragments.map((fragment) => fragment.priority)).toEqual([
      USER_RULE_FRAGMENT_PRIORITY,
      SKILL_CATALOG_FRAGMENT_PRIORITY,
      SKILL_EXPLICIT_FRAGMENT_PRIORITY,
    ]);
  });

  it("injects nothing for skills when none are discovered or no catalog line fits", () => {
    expect(assembleContextFragments({ homeDirectory: "/home/u", readRuleFile: () => missing, discoverSkills: () => skillScan() }))
      .toEqual([]);
    expect(assembleContextFragments({ homeDirectory: "/home/u", readRuleFile: () => missing, discoverSkills: () => skillScan([]) }))
      .toEqual([]);
  });

  it("does not inject explicit skill fragments without a prompt", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverSkills: () => skillScan([skillEntry("deploy", "Deploy it", "BODY")]),
    });
    expect(fragments.map((fragment) => fragment.key)).toEqual([SKILL_CATALOG_FRAGMENT_KEY]);
  });

  it("logs skipped skills and catalog trimming, never content or paths", () => {
    const warn = vi.fn();
    const logger = { ...nullLogger, warn };
    assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverSkills: () => ({ skills: [skillEntry("a", "alpha"), skillEntry("b", "beta")], skipped: ["missing_description", "not_utf8"] }),
      logger,
    });
    expect(warn.mock.calls.map((call) => call[0])).toEqual(["context.skill.skipped", "context.skill.skipped"]);
    expect(warn.mock.calls.map((call) => call[1]!.reason)).toEqual(["missing_description", "not_utf8"]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SKILL.md");
  });
});
