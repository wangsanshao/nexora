import { describe, expect, it } from "vitest";

import { buildToolCard, summarizeToolArguments } from "../../src/tui/cards.js";

function patchArguments(changes: readonly Record<string, unknown>[]): string {
  return JSON.stringify({ changes });
}

describe("buildToolCard", () => {
  it("renders a patch card as a unified diff with a counted file header", () => {
    const lines = buildToolCard(
      "apply_patch",
      patchArguments([
        { relativePath: "src/a.ts", expectedSha256: "sha256:one", find: "hello\nworld", replace: "hello\nnexora" },
      ]),
    );

    expect(lines).toEqual(["src/a.ts (+2 -2)", "- hello", "- world", "+ hello", "+ nexora"]);
  });

  it("separates multiple files with a divider and bounds files, lines and length", () => {
    const changes = Array.from({ length: 4 }, (_, index) => ({
      relativePath: `src/file-${index}.ts`,
      expectedSha256: "sha256:one",
      find: "1\n2\n3\n4\n5\n6",
      replace: "one\n2\n3\n4\n5\n6",
    }));
    const lines = buildToolCard("apply_patch", patchArguments(changes));

    expect(lines[0]).toBe("src/file-0.ts (+6 -6)");
    expect(lines).toContain("⋮");
    expect(lines.filter((line) => line === "⋮")).toHaveLength(2);
    expect(lines).toContain("- … 2 more line(s)");
    expect(lines.at(-1)).toBe("… 1 more file(s)");
    expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(15);

    const long = buildToolCard(
      "apply_patch",
      patchArguments([{ relativePath: "src/a.ts", expectedSha256: "sha256:one", find: "x".repeat(400), replace: "y" }]),
      { maxLineChars: 20 },
    );
    expect(long[0]).toBe("src/a.ts (+1 -1)");
    expect(long[1]).toBe(`- ${"x".repeat(20)}…`);
  });

  it("returns no body for tools without a patch", () => {
    expect(buildToolCard("read_file", JSON.stringify({ path: "prompt.txt" }))).toEqual([]);
    expect(buildToolCard("list_files", JSON.stringify({}))).toEqual([]);
    expect(buildToolCard("shell", JSON.stringify({ command: "npm", args: ["test", "--watch"] }))).toEqual([]);
  });

  it("ignores malformed, non-object and oversized arguments", () => {
    expect(buildToolCard("apply_patch", "not json")).toEqual([]);
    expect(buildToolCard("apply_patch", JSON.stringify(["changes"]))).toEqual([]);
    expect(buildToolCard("apply_patch", JSON.stringify(null))).toEqual([]);
    expect(buildToolCard("apply_patch", JSON.stringify({ changes: [], padding: "x".repeat(40_000) }))).toEqual([]);
  });

  it("sanitises control characters instead of emitting them", () => {
    const lines = buildToolCard(
      "apply_patch",
      patchArguments([{ relativePath: "a\u0000b.ts", expectedSha256: "sha256:one", find: "x\u0001y", replace: "z" }]),
    );
    expect(lines[0]).toBe("a b.ts (+1 -1)");
    expect(lines[1]).toBe("- x y");
    expect(lines[2]).toBe("+ z");
    expect(lines.join("\n")).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
  });

  it("handles changes that are not objects", () => {
    expect(buildToolCard("apply_patch", JSON.stringify({ changes: [null, 3, { relativePath: "b.ts" }] }))).toEqual([
      "b.ts (+0 -0)",
    ]);
  });
});

describe("summarizeToolArguments", () => {
  it("extracts the path for read_file and list_files", () => {
    expect(summarizeToolArguments("read_file", JSON.stringify({ path: "prompt.txt" })))
      .toEqual({ summary: "prompt.txt", command: false });
    expect(summarizeToolArguments("list_files", JSON.stringify({ path: "src" })))
      .toEqual({ summary: "src", command: false });
    expect(summarizeToolArguments("read_file", JSON.stringify({}))).toEqual({ summary: "", command: false });
  });

  it("prefers query then pattern for search_text", () => {
    expect(summarizeToolArguments("search_text", JSON.stringify({ query: "needle" })))
      .toEqual({ summary: "needle", command: false });
    expect(summarizeToolArguments("search_text", JSON.stringify({ pattern: "re.*" })))
      .toEqual({ summary: "re.*", command: false });
    expect(summarizeToolArguments("search_text", JSON.stringify({ query: "needle", pattern: "re" })))
      .toEqual({ summary: "needle", command: false });
  });

  it("counts files and lines for apply_patch", () => {
    const summary = summarizeToolArguments("apply_patch", JSON.stringify({
      changes: [
        { relativePath: "a.ts", find: "one\ntwo", replace: "uno" },
        { relativePath: "b.ts", find: "x", replace: "y\nz" },
      ],
    }));
    expect(summary).toEqual({ summary: "2 files (+3 -3)", command: false });
  });

  it("uses the command text and marks it as a command", () => {
    expect(summarizeToolArguments("shell", JSON.stringify({ command: "npm", args: ["test", "--watch"] })))
      .toEqual({ summary: "npm test --watch", command: true });
    expect(summarizeToolArguments("node_exec", JSON.stringify({ program: "node", argv: ["-e", "1"] })))
      .toEqual({ summary: "node -e 1", command: true });
  });

  it("picks the first string argument for MCP tools, else the first key=value", () => {
    expect(summarizeToolArguments("mcp__server__tool", JSON.stringify({ url: "https://x", count: 2 })))
      .toEqual({ summary: "https://x", command: false });
    expect(summarizeToolArguments("mcp__server__tool", JSON.stringify({ count: 2 })))
      .toEqual({ summary: "count=2", command: false });
    expect(summarizeToolArguments("mcp__server__tool", JSON.stringify({})))
      .toEqual({ summary: "", command: false });
  });

  it("returns an empty summary for malformed or non-object arguments", () => {
    expect(summarizeToolArguments("read_file", "not json")).toEqual({ summary: "", command: false });
    expect(summarizeToolArguments("read_file", JSON.stringify(["path"]))).toEqual({ summary: "", command: false });
    expect(summarizeToolArguments("unknown_tool", JSON.stringify({ path: "x" }))).toEqual({ summary: "", command: false });
  });
});
