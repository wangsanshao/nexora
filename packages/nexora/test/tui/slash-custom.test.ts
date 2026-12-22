import { describe, expect, it } from "vitest";

import { buildCommandCatalog, type CommandCandidate, type CommandLayer } from "../../src/application/commands/catalog.js";
import { parseCommandFile } from "../../src/application/commands/parse.js";
import {
  buildSlashTable,
  builtinSlashNames,
  completeSlashCommand,
  customSlashCommands,
  formatSlashFooter,
  formatSlashRows,
  maxSlashRows,
  moveSlashIndex,
  slashCommands,
  slashSuggestions,
  slashViewport,
  type SlashCommand,
} from "../../src/tui/slash-commands.js";
import { displayWidth } from "../../src/tui/status.js";

const names = (list: readonly SlashCommand[]): string[] => list.map((command) => command.name);

function custom(layer: CommandLayer, name: string, source = `description of ${name}`): CommandCandidate {
  const parsed = parseCommandFile(source);
  if (!parsed.ok) throw new Error(parsed.code);
  return { ...parsed.value, layer, name, sourceBytes: source.length };
}

function tableOf(candidates: readonly CommandCandidate[]): readonly SlashCommand[] {
  return buildSlashTable(buildCommandCatalog({ builtinNames: builtinSlashNames.map((name) => name.slice(1)), candidates }));
}

describe("custom commands in the table", () => {
  it("adds them after the built-ins with their source, hint and description", () => {
    const table = tableOf([
      custom("user", "review", "---\ndescription: Review the branch\nargument-hint: [pr]\n---\nBody"),
      custom("compat", "opsx-apply", "---\ndescription: Implement tasks\nargument-hint: command arguments\n---\nBody"),
    ]);
    expect(names(table)).toEqual(["/model", "/attach", "/image", "/detach", "/paste-image", "/help", "/mcp", "/skill", "/commands", "/rule", "/scroll-speed", "/permissions", "/update", "/opsx-apply", "/review"]);
    expect(table.find((command) => command.name === "/review")).toEqual({
      name: "/review", description: "Review the branch", takesArgument: true, source: "user", argumentHint: "[pr]",
    });
    // The generator's literal "command arguments" is not a hint, so the row stays clean.
    expect(table.find((command) => command.name === "/opsx-apply")).toEqual({
      name: "/opsx-apply", description: "Implement tasks", takesArgument: false, source: "compat",
    });
  });

  it("takes an argument when the template has a placeholder even without a hint", () => {
    const [command] = customSlashCommands(buildCommandCatalog({ builtinNames: [], candidates: [custom("user", "greet", "Hi $1")] }));
    expect(command).toMatchObject({ takesArgument: true });
    expect(command?.argumentHint).toBeUndefined();
    expect(completeSlashCommand(command!)).toBe("/greet ");
  });

  it("never lists a command a built-in owns, and never lists the loser of a name clash", () => {
    const table = tableOf([custom("user", "model"), custom("user", "same"), custom("compat", "same")]);
    expect(names(table)).toEqual(["/model", "/attach", "/image", "/detach", "/paste-image", "/help", "/mcp", "/skill", "/commands", "/rule", "/scroll-speed", "/permissions", "/update", "/same"]);
    expect(table.at(-1)?.source).toBe("user");
  });

  it("shadows a custom command named commands as a built-in and reports why", () => {
    const catalog = buildCommandCatalog({
      builtinNames: builtinSlashNames.map((name) => name.slice(1)),
      candidates: [custom("user", "commands")],
    });
    const table = buildSlashTable(catalog);
    expect(table.filter((command) => command.name === "/commands")).toHaveLength(1);
    expect(table.find((command) => command.name === "/commands")?.source).toBeUndefined();
    expect(catalog.commands).toEqual([]);
    expect(catalog.shadowed.map((entry) => [entry.name, entry.shadowedBy])).toEqual([["commands", "built-in"]]);
    expect(catalog.diagnostics).toContainEqual({
      code: "shadowed_by_builtin",
      layer: "user",
      name: "commands",
      shadowedBy: "built-in",
    });
  });
});

describe("candidate order", () => {
  const table = tableOf([
    custom("compat", "review-compat"),
    custom("user", "review-pr"),
    custom("user", "review"),
    custom("user", "alpha"),
  ]);

  it("puts an exact match first, then built-ins in table order, then custom by source and name", () => {
    expect(names(slashSuggestions("/review", table))).toEqual(["/review", "/review-pr", "/review-compat"]);
    expect(names(slashSuggestions("/", table))).toEqual([
      "/model", "/attach", "/image", "/detach", "/paste-image", "/help", "/mcp", "/skill", "/commands", "/rule", "/scroll-speed", "/permissions", "/update", "/alpha", "/review", "/review-pr", "/review-compat",
    ]);
    expect(names(slashSuggestions("/REV", table))).toEqual(["/review", "/review-pr", "/review-compat"]);
  });

  it("filters custom commands by prefix, so a namespace prefix works", () => {
    const namespaced = tableOf([custom("user", "opsx:propose"), custom("user", "opsx:apply"), custom("user", "other")]);
    expect(names(slashSuggestions("/opsx:", namespaced))).toEqual(["/opsx:apply", "/opsx:propose"]);
  });
});

describe("rows with sources", () => {
  const table = tableOf([
    custom("user", "review", "---\ndescription: Review the branch\nargument-hint: [pr]\n---\nB"),
    custom("compat", "opsx-propose", "---\ndescription: Propose a change\n---\nB"),
  ]);

  it("shows the hint after the name and a source tag before the description", () => {
    // Twelve built-ins plus two custom commands exceed the window, so select the
    // last row to bring both tagged commands into view.
    const rows = formatSlashRows(slashSuggestions("/", table), 14, 100);
    // Columns: marker, label (widest is "/opsx-propose", 13), tag (widest is "[codex]", 7), description.
    // Built-ins have no tag but keep the column, so every description lines up.
    expect(rows[0]).toBe(`  ${"/skill".padEnd(13)}  ${"".padEnd(7)}  insert a skill by name`);
    // User commands come before Codex ones whatever their names (user > compat).
    expect(rows[6]).toBe(`  ${"/review [pr]".padEnd(13)}  ${"[user]".padEnd(7)}  Review the branch`);
    expect(rows[7]).toBe(`> ${"/opsx-propose".padEnd(13)}  ${"[codex]".padEnd(7)}  Propose a change`);
    const columns = new Set(rows.slice(6).map((row) => row.search(/\[(?:user|codex)\]/u)));
    expect(columns.size).toBe(1);
  });

  it("leaves the tag column out entirely when no candidate has a source", () => {
    expect(formatSlashRows(slashCommands, 0, 80)[0]).toBe(`> ${"/model".padEnd(12)}  switch the model for the next Turn`);
  });

  it("cuts the description before the tag when the row is too narrow", () => {
    const row = formatSlashRows(slashSuggestions("/opsx", table), 0, 28)[0]!;
    expect(displayWidth(row)).toBeLessThanOrEqual(28);
    expect(row).toContain("[codex]");
    expect(row.endsWith("…")).toBe(true);
  });

  it("keeps every row inside the width for wide characters in hints and descriptions", () => {
    const wide = tableOf([custom("user", "ab", "x")]);
    const cjk: SlashCommand = {
      name: "/cjk", description: "很长的中文说明".repeat(6), takesArgument: true, source: "user", argumentHint: "[参数名]",
    };
    for (const columns of [1, 2, 7, 15, 30, 61]) {
      for (const row of formatSlashRows([...wide, cjk, ...slashCommands], 1, columns)) {
        expect(displayWidth(row), `${columns}: ${row}`).toBeLessThanOrEqual(columns);
      }
    }
  });
});

describe("viewport", () => {
  const many = tableOf(Array.from({ length: 20 }, (_value, index) => custom("user", `c${String(index).padStart(2, "0")}`)));
  const all = slashSuggestions("/", many);

  it("shows at most the row limit and keeps the selection inside", () => {
    expect(all).toHaveLength(33);
    for (let selected = 0; selected < all.length; selected += 1) {
      const rows = formatSlashRows(all, selected, 80);
      expect(rows.length).toBeLessThanOrEqual(maxSlashRows);
      expect(rows.filter((row) => row.startsWith(">"))).toHaveLength(1);
      const window = slashViewport(all.length, selected);
      expect(window.end - window.start).toBe(maxSlashRows);
      expect(selected).toBeGreaterThanOrEqual(window.start);
      expect(selected).toBeLessThan(window.end);
    }
  });

  it("wraps like the rest of the list and scrolls to the far end", () => {
    const last = moveSlashIndex(0, -1, all.length);
    expect(last).toBe(32);
    const rows = formatSlashRows(all, last, 80);
    expect(rows.at(-1)).toContain("/c19");
    expect(rows.at(-1)!.startsWith(">")).toBe(true);
    expect(rows[0]).not.toContain("/model");
  });

  it("tells the user where they are in a long list and says nothing for a short one", () => {
    expect(formatSlashFooter(24, 0, 80)).toBe("  1-8 of 24 · ↑/↓ for more");
    expect(formatSlashFooter(24, 23, 80)).toBe("  17-24 of 24 · ↑/↓ for more");
    expect(formatSlashFooter(8, 3, 80)).toBeNull();
    expect(formatSlashFooter(0, 0, 80)).toBeNull();
    expect(displayWidth(formatSlashFooter(24, 12, 12)!)).toBeLessThanOrEqual(12);
  });

  it("does not window a list that fits", () => {
    expect(slashViewport(5, 4)).toEqual({ start: 0, end: 5 });
    expect(slashViewport(8, 7)).toEqual({ start: 0, end: 8 });
  });
});
