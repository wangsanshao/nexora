import { describe, expect, it } from "vitest";

import {
  buildCommandCatalogFragment,
  commandCatalogPath,
  COMMAND_CATALOG_FRAGMENT_KEY,
  COMMAND_CATALOG_FRAGMENT_PRIORITY,
} from "../../../src/application/context/command-catalog.js";
import type { CommandCandidate, CommandLayer } from "../../../src/application/commands/catalog.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";
import { SKILL_CATALOG_FRAGMENT_PRIORITY, SKILL_EXPLICIT_FRAGMENT_PRIORITY } from "../../../src/application/context/skill.js";

function command(
  name: string,
  opts: { layer?: CommandLayer; description?: string; descriptionFromFrontmatter?: boolean } = {},
): CommandCandidate {
  return {
    name,
    layer: opts.layer ?? "user",
    description: opts.description ?? "a description",
    descriptionFromFrontmatter: opts.descriptionFromFrontmatter ?? true,
    argumentHint: undefined,
    body: "body",
    ignoredKeys: [],
    warnings: [],
    usesPlaceholders: false,
    sourceBytes: 10,
  };
}

describe("command catalog composition (ADR-0049)", () => {
  it("renders one line per command with name, description and ~-abbreviated path", () => {
    const content = buildCommandCatalogFragment([
      command("review", { description: "Review the branch" }),
      command("opsx:propose", { description: "Propose a change" }),
    ]);
    expect(content).toBe(
      "## Commands\n" +
        "- review: Review the branch (file: ~/.nexora/commands/review.md)\n" +
        "- opsx:propose: Propose a change (file: ~/.nexora/commands/opsx/propose.md)\n",
    );
  });

  it("omits the description when it was not written in the frontmatter", () => {
    const content = buildCommandCatalogFragment([
      command("derived", { description: "derived", descriptionFromFrontmatter: false }),
    ]);
    expect(content).toBe("## Commands\n- derived (file: ~/.nexora/commands/derived.md)\n");
  });

  it("returns no content when there are no commands", () => {
    expect(buildCommandCatalogFragment([])).toBe("");
  });

  it("derives the ~-abbreviated path per layer", () => {
    expect(commandCatalogPath("user", "review")).toBe("~/.nexora/commands/review.md");
    expect(commandCatalogPath("user", "opsx:propose")).toBe("~/.nexora/commands/opsx/propose.md");
    expect(commandCatalogPath("compat", "opsx-apply")).toBe("~/.codex/prompts/opsx-apply.md");
  });
});

describe("command catalog fragment key and priority (ADR-0049)", () => {
  it("sits between the skill catalog and explicit skill bodies", () => {
    expect(COMMAND_CATALOG_FRAGMENT_KEY).toBe("command:catalog");
    expect(COMMAND_CATALOG_FRAGMENT_PRIORITY).toBe(250);
    expect(COMMAND_CATALOG_FRAGMENT_PRIORITY).toBeGreaterThan(SKILL_CATALOG_FRAGMENT_PRIORITY);
    expect(COMMAND_CATALOG_FRAGMENT_PRIORITY).toBeLessThan(SKILL_EXPLICIT_FRAGMENT_PRIORITY);
    expect(COMMAND_CATALOG_FRAGMENT_PRIORITY).toBeLessThan(COMPACTION_SUMMARY_FRAGMENT_PRIORITY);
  });
});
