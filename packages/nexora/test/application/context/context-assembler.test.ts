import { describe, expect, it, vi } from "vitest";

import {
  RULES_DIRECTORY_FRAGMENT_PRIORITY,
  USER_RULE_FRAGMENT_KEY,
  USER_RULE_FRAGMENT_PRIORITY,
  assembleContextFragments,
  rulesDirectoryFragmentKey,
  type CommandDiscoverer,
  type UserRuleDirectoryReader,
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
import {
  COMMAND_CATALOG_FRAGMENT_KEY,
  COMMAND_CATALOG_FRAGMENT_PRIORITY,
} from "../../../src/application/context/command-catalog.js";
import type { CommandCandidate, CommandCatalog } from "../../../src/application/commands/catalog.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";
import { nullLogger } from "../../../src/ports/logger.js";

const ok = (content: string): ReturnType<UserRuleFileReader> => ({ ok: true, content, bytes: Buffer.byteLength(content, "utf8") });
const missing: ReturnType<UserRuleFileReader> = { ok: false, reason: "missing" };
const noDirectory: ReturnType<UserRuleDirectoryReader> = { entries: [], skipped: [] };
const skillEntry = (name: string, description: string, body = "body", enabled = true): DiscoveredSkill => ({ name, description, body, enabled });
const skillScan = (skills: readonly DiscoveredSkill[] = []): ReturnType<SkillDiscoverer> => ({ skills, skipped: [] });
const commandEntry = (
  name: string,
  description: string,
  layer: CommandCandidate["layer"] = "user",
  descriptionFromFrontmatter = true,
): CommandCandidate => ({
  name, layer, description, descriptionFromFrontmatter,
  argumentHint: undefined, body: "body", ignoredKeys: [], warnings: [], usesPlaceholders: false, sourceBytes: 10,
});
const commandScan = (commands: readonly CommandCandidate[] = []): CommandCatalog => ({
  commands, shadowed: [], diagnostics: [], truncated: false,
});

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

  it("uses a frontmatter name (without .md) as the fragment key", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      readRuleDirectory: () => ({
        entries: [{ name: "code-style", content: "be concise", bytes: 10 }],
        skipped: [],
      }),
    });
    expect(fragments).toEqual([{
      key: rulesDirectoryFragmentKey("code-style"),
      role: "system",
      priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
      content: "be concise",
      contentHash: hashText("be concise"),
    }]);
    expect(rulesDirectoryFragmentKey("code-style")).toBe("rule:user:code-style");
  });

  it("skips and logs a rule whose name collides with the AGENTS.md key", () => {
    const warn = vi.fn();
    const logger = { ...nullLogger, warn };
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      readRuleDirectory: () => ({
        entries: [{ name: "AGENTS.md", content: "should not inject", bytes: 1 }],
        skipped: [],
      }),
      logger,
    });
    expect(fragments).toEqual([]);
    expect(warn).toHaveBeenCalledWith("context.rule.name_conflict", { name: "AGENTS.md", reason: "reserved" });
    // The log carries only name and reason, never content or a path.
    expect(JSON.stringify(warn.mock.calls)).not.toContain("/home/u");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("should not inject");
  });

  it("deduplicates rules by final key, keeping the first by file name", () => {
    const warn = vi.fn();
    const logger = { ...nullLogger, warn };
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      readRuleDirectory: () => ({
        entries: [
          { name: "shared", content: "first", bytes: 5 },
          { name: "shared", content: "second", bytes: 6 },
        ],
        skipped: [],
      }),
      logger,
    });
    expect(fragments).toEqual([{
      key: rulesDirectoryFragmentKey("shared"),
      role: "system",
      priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
      content: "first",
      contentHash: hashText("first"),
    }]);
    expect(warn).toHaveBeenCalledWith("context.rule.name_conflict", { name: "shared", reason: "duplicate" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("second");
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

describe("ContextAssembler skills (ADR-0052)", () => {
  it("injects the catalog fragment with the agreed key, role, priority and content", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverSkills: () => skillScan([skillEntry("deploy", "Deploy it")]),
    });
    const content = "## Skills\n- deploy: Deploy it (file: ~/.nexora/skills/deploy/SKILL.md)\n";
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

  it("excludes disabled skills from the catalog and logs a name+reason warn", () => {
    const warn = vi.fn();
    const logger = { ...nullLogger, warn };
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverSkills: () => skillScan([skillEntry("on", "on desc"), skillEntry("off", "off desc", "OFF BODY", false)]),
      logger,
    });
    const content = "## Skills\n- on: on desc (file: ~/.nexora/skills/on/SKILL.md)\n";
    expect(fragments).toEqual([{
      key: SKILL_CATALOG_FRAGMENT_KEY,
      role: "system",
      priority: SKILL_CATALOG_FRAGMENT_PRIORITY,
      content,
      contentHash: hashText(content),
    }]);
    expect(warn.mock.calls.map((call) => call[0])).toEqual(["context.skill.disabled"]);
    expect(warn.mock.calls.map((call) => call[1])).toEqual([{ name: "off", reason: "disabled" }]);
    // The disabled warn carries only name + reason, never the body or a path.
    expect(JSON.stringify(warn.mock.calls)).not.toContain("OFF BODY");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SKILL.md");
  });

  it("does not inject a disabled skill on a $name mention", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      prompt: "run $off and $on",
      discoverSkills: () => skillScan([skillEntry("on", "on desc", "ON BODY"), skillEntry("off", "off desc", "OFF BODY", false)]),
    });
    expect(fragments.map((fragment) => fragment.key)).toEqual([
      SKILL_CATALOG_FRAGMENT_KEY,
      skillExplicitFragmentKey("on"),
    ]);
    expect(fragments.some((fragment) => fragment.key === skillExplicitFragmentKey("off"))).toBe(false);
  });
});

describe("ContextAssembler commands (ADR-0049)", () => {
  it("injects the command catalog fragment with the agreed key, role, priority and content", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverCommands: () => commandScan([commandEntry("review", "Review the branch")]),
    });
    const content = "## Commands\n- review: Review the branch (file: ~/.nexora/commands/review.md)\n";
    expect(fragments).toEqual([{
      key: COMMAND_CATALOG_FRAGMENT_KEY,
      role: "system",
      priority: COMMAND_CATALOG_FRAGMENT_PRIORITY,
      content,
      contentHash: hashText(content),
    }]);
  });

  it("injects nothing when there are no commands", () => {
    expect(assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverCommands: () => commandScan(),
    })).toEqual([]);
  });

  it("lists a compat command with its ~/.codex/prompts path", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverCommands: () => commandScan([commandEntry("opsx-apply", "Apply", "compat")]),
    });
    expect(fragments[0]!.content).toBe("## Commands\n- opsx-apply: Apply (file: ~/.codex/prompts/opsx-apply.md)\n");
  });

  it("omits the description of a command whose description was not written in frontmatter", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => missing,
      discoverCommands: () => commandScan([commandEntry("derived", "derived", "user", false)]),
    });
    expect(fragments[0]!.content).toBe("## Commands\n- derived (file: ~/.nexora/commands/derived.md)\n");
  });

  it("orders rule, skill catalog, command catalog and explicit skill by their priority bands", () => {
    const fragments = assembleContextFragments({
      homeDirectory: "/home/u",
      readRuleFile: () => ok("RULE"),
      prompt: "use $deploy",
      discoverSkills: () => skillScan([skillEntry("deploy", "Deploy it", "BODY")]),
      discoverCommands: () => commandScan([commandEntry("review", "Review")]),
    });
    expect(fragments.map((fragment) => fragment.key)).toEqual([
      USER_RULE_FRAGMENT_KEY,
      SKILL_CATALOG_FRAGMENT_KEY,
      COMMAND_CATALOG_FRAGMENT_KEY,
      skillExplicitFragmentKey("deploy"),
    ]);
    expect(fragments.map((fragment) => fragment.priority)).toEqual([
      USER_RULE_FRAGMENT_PRIORITY,
      SKILL_CATALOG_FRAGMENT_PRIORITY,
      COMMAND_CATALOG_FRAGMENT_PRIORITY,
      SKILL_EXPLICIT_FRAGMENT_PRIORITY,
    ]);
  });
});
