import { describe, expect, it } from "vitest";

import {
  builtinSlashNames,
  completeSlashCommand,
  formatSlashRows,
  looksLikePath,
  moveSlashIndex,
  parseSlashInput,
  slashCommands,
  slashSuggestions,
  type SlashCommand,
} from "../../src/tui/slash-commands.js";
import { displayWidth } from "../../src/tui/status.js";

const names = (list: readonly SlashCommand[]): string[] => list.map((command) => command.name);

describe("slashSuggestions", () => {
  it("lists every command for a bare slash", () => {
    expect(names(slashSuggestions("/"))).toEqual(["/model", "/attach", "/image", "/detach", "/paste-image", "/help", "/mcp", "/skill", "/commands", "/rule", "/scroll-speed", "/permissions", "/update"]);
  });

  it("filters by prefix, ignoring case", () => {
    expect(names(slashSuggestions("/a"))).toEqual(["/attach"]);
    expect(names(slashSuggestions("/D"))).toEqual(["/detach"]);
    expect(names(slashSuggestions("/model"))).toEqual(["/model"]);
  });

  it("shows nothing without a match or without a leading slash", () => {
    expect(slashSuggestions("/zzz")).toEqual([]);
    expect(slashSuggestions("")).toEqual([]);
    expect(slashSuggestions("model")).toEqual([]);
    expect(slashSuggestions(" /model")).toEqual([]);
  });

  it("closes once an argument is being typed", () => {
    expect(slashSuggestions("/model ")).toEqual([]);
    expect(slashSuggestions("/attach a.png")).toEqual([]);
  });

  it("reads from the table it is given", () => {
    const extra: SlashCommand = { name: "/mock", description: "x", takesArgument: false };
    expect(names(slashSuggestions("/m", [...slashCommands, extra]))).toEqual(["/model", "/mcp", "/mock"]);
  });
});

describe("completeSlashCommand", () => {
  it("leaves a space after commands that take an argument", () => {
    const [model, attach, image, detach] = slashCommands as readonly [SlashCommand, SlashCommand, SlashCommand, SlashCommand];
    expect(completeSlashCommand(model)).toBe("/model ");
    expect(completeSlashCommand(attach)).toBe("/attach ");
    expect(completeSlashCommand(image)).toBe("/image ");
    expect(completeSlashCommand(detach)).toBe("/detach");
  });
});

describe("moveSlashIndex", () => {
  it("wraps in both directions", () => {
    expect(moveSlashIndex(0, 1, 3)).toBe(1);
    expect(moveSlashIndex(2, 1, 3)).toBe(0);
    expect(moveSlashIndex(0, -1, 3)).toBe(2);
    expect(moveSlashIndex(0, 1, 0)).toBe(0);
  });
});

describe("formatSlashRows", () => {
  it("marks the selected row with > so it survives NO_COLOR", () => {
    const rows = formatSlashRows(slashCommands, 1, 80);
    expect(rows[0]!.startsWith("  /model")).toBe(true);
    expect(rows[1]!.startsWith("> /attach")).toBe(true);
    expect(rows[2]!.startsWith("  /image")).toBe(true);
  });

  it("truncates by display width, including CJK descriptions", () => {
    const wide: SlashCommand = { name: "/说明", description: "很长的中文说明文字".repeat(5), takesArgument: false };
    for (const columns of [1, 2, 5, 11, 20, 33]) {
      for (const row of formatSlashRows([...slashCommands, wide], 3, columns)) {
        expect(displayWidth(row)).toBeLessThanOrEqual(columns);
      }
    }
  });
});

describe("parseSlashInput", () => {
  it.each([
    ["/model", { name: "/model", rest: "" }],
    ["  /model  gpt  ", { name: "/model", rest: "gpt" }],
    ["/model\tgpt", { name: "/model", rest: "gpt" }],
    ["/modelfoo bar", { name: "/modelfoo", rest: "bar" }],
    ["/attach a b.png", { name: "/attach", rest: "a b.png" }],
    ["/", { name: "/", rest: "" }],
    ["/a\nb", { name: "/a", rest: "b" }],
  ])("%j", (text, expected) => {
    expect(parseSlashInput(text)).toEqual(expected);
  });

  it.each(["", "model", "hello /model", "\\/model"])("%j is not slash input", (text) => {
    expect(parseSlashInput(text)).toBeNull();
  });
});

describe("looksLikePath", () => {
  it("treats a second slash in the first word as a path", () => {
    expect(looksLikePath("/usr/bin/env")).toBe(true);
    expect(looksLikePath("/tmp/")).toBe(true);
    expect(looksLikePath("/model")).toBe(false);
    expect(looksLikePath("/opsx:propose")).toBe(false);
  });
});

describe("builtinSlashNames", () => {
  it("names every command the surface dispatches itself", () => {
    for (const command of slashCommands) expect(builtinSlashNames).toContain(command.name);
    expect(builtinSlashNames).toContain("/provider");
  });

  it("registers /image as an image alias taking a path", () => {
    expect(slashCommands.find((command) => command.name === "/image")).toEqual({
      name: "/image",
      description: "attach an image: /image <path>",
      takesArgument: true,
    });
    expect(builtinSlashNames).toContain("/image");
    expect(names(slashSuggestions("/im"))).toEqual(["/image"]);
    expect(names(slashSuggestions("/ment"))).toEqual([]);
  });

  it("registers /update as a no-argument built-in with a description", () => {
    const update = slashCommands.find((command) => command.name === "/update");
    expect(update).toMatchObject({
      name: "/update",
      description: "check for and install the latest version",
      takesArgument: false,
    });
    expect(names(slashSuggestions("/up"))).toEqual(["/update"]);
  });

  it("registers /commands as a no-argument built-in that opens the command picker", () => {
    expect(slashCommands.find((command) => command.name === "/commands")).toEqual({
      name: "/commands",
      description: "pick a custom command to insert",
      takesArgument: false,
    });
    expect(builtinSlashNames).toContain("/commands");
    expect(names(slashSuggestions("/com"))).toEqual(["/commands"]);
  });
});
