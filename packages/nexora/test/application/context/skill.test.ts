import { describe, expect, it } from "vitest";

import {
  SKILL_CATALOG_FRAGMENT_KEY,
  SKILL_CATALOG_FRAGMENT_PRIORITY,
  SKILL_EXPLICIT_FRAGMENT_PRIORITY,
  buildSkillCatalog,
  cleanSkillName,
  detectSkillMentions,
  maximumSkillBodyBytes,
  parseSkillMarkdown,
  skillExplicitFragmentKey,
  truncateUtf8,
  type DiscoveredSkill,
} from "../../../src/application/context/skill.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";

function skill(name: string, description: string, body = "body"): DiscoveredSkill {
  return { name, description, body };
}

describe("SKILL.md frontmatter parsing (ADR-0052)", () => {
  it("parses name, description and body, ignoring unknown fields", () => {
    const source = [
      "---",
      "name: deploy",
      "description: Deploy the service",
      "license: MIT",
      "metadata:",
      "  author: someone",
      "---",
      "# Deploy",
      "Run the deploy.",
      "",
    ].join("\n");
    const result = parseSkillMarkdown(source, "fallback");
    expect(result).toEqual({
      ok: true,
      value: { name: "deploy", description: "Deploy the service", body: "# Deploy\nRun the deploy." },
    });
  });

  it("falls back to the directory name when name is absent", () => {
    const source = ["---", "description: Do a thing", "---", "body"].join("\n");
    expect(parseSkillMarkdown(source, "dir-name")).toEqual({
      ok: true,
      value: { name: "dir-name", description: "Do a thing", body: "body" },
    });
  });

  it("fails with missing_description when description is absent or empty", () => {
    expect(parseSkillMarkdown("---\nname: x\n---\nbody", "dir")).toEqual({ ok: false, code: "missing_description" });
    expect(parseSkillMarkdown("---\nname: x\ndescription:\n---\nbody", "dir")).toEqual({ ok: false, code: "missing_description" });
  });

  it("fails with missing_frontmatter when the block is absent or unclosed", () => {
    expect(parseSkillMarkdown("no frontmatter", "dir")).toEqual({ ok: false, code: "missing_frontmatter" });
    expect(parseSkillMarkdown("---\nname: x\ndescription: y\n", "dir")).toEqual({ ok: false, code: "missing_frontmatter" });
  });

  it("fails with invalid_frontmatter on a structurally invalid top-level line", () => {
    const source = ["---", "this is not yaml", "description: y", "---", "body"].join("\n");
    expect(parseSkillMarkdown(source, "dir")).toEqual({ ok: false, code: "invalid_frontmatter" });
  });

  it("fails with name_too_long when the name exceeds 64 code points", () => {
    const long = "n".repeat(65);
    expect(parseSkillMarkdown(`---\nname: ${long}\ndescription: y\n---\nbody`, "dir")).toEqual({ ok: false, code: "name_too_long" });
    // The directory fallback is checked the same way.
    expect(parseSkillMarkdown("---\ndescription: y\n---\nbody", long)).toEqual({ ok: false, code: "name_too_long" });
  });

  it("cleans the name to a single line and collapses whitespace", () => {
    expect(cleanSkillName("my\t\n skill  name ")).toBe("my skill name");
  });

  it("truncates an over-long description with an ellipsis", () => {
    const result = parseSkillMarkdown(`---\ndescription: ${"d".repeat(5000)}\n---\nbody`, "dir");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.description).toBe(`${"d".repeat(1023)}…`);
      expect(result.value.description.length).toBe(1024);
    }
  });

  it("keeps a value containing colons intact (split at the first colon)", () => {
    const source = ["---", "description: Build for AWS: ECS", "---", "body"].join("\n");
    const result = parseSkillMarkdown(source, "dir");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.description).toBe("Build for AWS: ECS");
  });
});

describe("skill catalog composition and trimming (ADR-0052)", () => {
  it("renders one full line per skill", () => {
    const catalog = buildSkillCatalog([skill("a", "alpha"), skill("b", "beta")]);
    expect(catalog).toEqual({ content: "## Skills\n- a: alpha\n- b: beta\n", truncatedDescriptions: 0, omittedSkills: 0 });
  });

  it("returns no content when there are no skills", () => {
    expect(buildSkillCatalog([])).toEqual({ content: "", truncatedDescriptions: 0, omittedSkills: 0 });
  });

  it("drops descriptions first, then omits entire lines when the budget is exhausted", () => {
    const long = "x".repeat(200);
    const skills = Array.from({ length: 40 }, (_, index) => skill(`s${index}`, long));
    const catalog = buildSkillCatalog(skills, 500);
    expect(catalog.content.startsWith("## Skills\n")).toBe(true);
    // Some full lines fit, some lose their description, and the rest are omitted.
    expect(catalog.truncatedDescriptions).toBeGreaterThan(0);
    expect(catalog.omittedSkills).toBeGreaterThan(0);
    // The produced content stays within budget.
    expect(catalog.content.length).toBeLessThanOrEqual(500);
    // The three counts account for every skill: full + name-only + omitted.
    const fullLines = (catalog.content.match(/: /g) ?? []).length;
    expect(fullLines + catalog.truncatedDescriptions + catalog.omittedSkills).toBe(40);
  });

  it("prioritises names over descriptions", () => {
    // Two skills, budget fits only the header plus name-only lines.
    const catalog = buildSkillCatalog([skill("a", "long description"), skill("b", "another long description")], 30);
    expect(catalog.content).toBe("## Skills\n- a\n- b\n");
    expect(catalog.truncatedDescriptions).toBe(2);
    expect(catalog.omittedSkills).toBe(0);
  });

  it("returns empty content when not even one name-only line fits", () => {
    const catalog = buildSkillCatalog([skill("a", "desc")], 10);
    expect(catalog).toEqual({ content: "", truncatedDescriptions: 0, omittedSkills: 1 });
  });
});

describe("skill mention detection (ADR-0052)", () => {
  const skills = [skill("deploy", "deploy it"), skill("review", "review it")];

  it("detects the $name sigil", () => {
    expect(detectSkillMentions("please run $deploy now", skills)).toEqual(["deploy"]);
  });

  it("detects multiple mentioned skills, sorted", () => {
    expect(detectSkillMentions("use $review then $deploy", skills)).toEqual(["deploy", "review"]);
  });

  it("detects the [$name](path) link form, with and without a $ prefix", () => {
    expect(detectSkillMentions("see [deploy](./skills/deploy/SKILL.md)", skills)).toEqual(["deploy"]);
    expect(detectSkillMentions("see [$review](./skills/review/SKILL.md)", skills)).toEqual(["review"]);
  });

  it("does not match a non-existent skill name", () => {
    expect(detectSkillMentions("run $missing and $deploy", skills)).toEqual(["deploy"]);
  });

  it("does not resolve a common environment variable as a skill", () => {
    const withEnv = [skill("HOME", "the home skill")];
    expect(detectSkillMentions("echo $HOME please", withEnv)).toEqual([]);
    expect(detectSkillMentions("$PATH is long", withEnv)).toEqual([]);
    // The link form is an explicit reference and still resolves.
    expect(detectSkillMentions("see [$HOME](./HOME/SKILL.md)", withEnv)).toEqual(["HOME"]);
  });

  it("matches names case-sensitively", () => {
    expect(detectSkillMentions("use $Deploy", skills)).toEqual([]);
  });

  it("returns an empty list when there are no skills", () => {
    expect(detectSkillMentions("$anything", [])).toEqual([]);
  });
});

describe("explicit skill body truncation (ADR-0052)", () => {
  it("leaves a body within the limit intact", () => {
    expect(truncateUtf8("hello", maximumSkillBodyBytes)).toEqual({ text: "hello", truncated: false });
  });

  it("truncates to the byte limit on a code-point boundary", () => {
    const body = "a".repeat(maximumSkillBodyBytes) + "é"; // é is 2 bytes in UTF-8
    const result = truncateUtf8(body, maximumSkillBodyBytes);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, "utf8")).toBe(maximumSkillBodyBytes);
    expect(result.text).toBe("a".repeat(maximumSkillBodyBytes));
  });

  it("never splits a multi-byte character", () => {
    // A body whose first byte overflow lands in the middle of a multi-byte char.
    const result = truncateUtf8("a".repeat(maximumSkillBodyBytes - 1) + "é", maximumSkillBodyBytes);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(maximumSkillBodyBytes);
    expect(result.text.endsWith("é")).toBe(false);
  });
});

describe("skill fragment keys and priorities (ADR-0052)", () => {
  it("uses the agreed catalog key and priority band", () => {
    expect(SKILL_CATALOG_FRAGMENT_KEY).toBe("skill:catalog");
    expect(SKILL_CATALOG_FRAGMENT_PRIORITY).toBe(200);
    expect(SKILL_CATALOG_FRAGMENT_PRIORITY).toBeGreaterThan(100);
    expect(SKILL_CATALOG_FRAGMENT_PRIORITY).toBeLessThan(COMPACTION_SUMMARY_FRAGMENT_PRIORITY);
  });

  it("places explicit skill fragments after the catalog and before the summary", () => {
    expect(SKILL_EXPLICIT_FRAGMENT_PRIORITY).toBe(300);
    expect(SKILL_EXPLICIT_FRAGMENT_PRIORITY).toBeGreaterThan(SKILL_CATALOG_FRAGMENT_PRIORITY);
    expect(SKILL_EXPLICIT_FRAGMENT_PRIORITY).toBeLessThan(COMPACTION_SUMMARY_FRAGMENT_PRIORITY);
    expect(skillExplicitFragmentKey("deploy")).toBe("skill:deploy");
  });
});
