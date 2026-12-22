import { describe, expect, it } from "vitest";

import { buildToolCard, buildToolInputLines, summarizeToolArguments } from "../../src/tui/cards.js";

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

  it("keeps every file, every diff line and full long lines by default", () => {
    const changes = Array.from({ length: 4 }, (_, index) => ({
      relativePath: `src/file-${index}.ts`,
      expectedSha256: "sha256:one",
      find: "1\n2\n3\n4\n5\n6",
      replace: "one\n2\n3\n4\n5\n6",
    }));
    const lines = buildToolCard("apply_patch", patchArguments(changes));

    expect(lines[0]).toBe("src/file-0.ts (+6 -6)");
    expect(lines.filter((line) => line === "⋮")).toHaveLength(3);
    expect(lines).toContain("+ one");
    expect(lines).toContain("+ 6");
    expect(lines.some((line) => line.includes("more line(s)"))).toBe(false);
    expect(lines.some((line) => line.includes("more file(s)"))).toBe(false);
    expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(24);

    const longLine = "x".repeat(400);
    const long = buildToolCard(
      "apply_patch",
      patchArguments([
        { relativePath: `src/${longLine}.ts`, expectedSha256: "sha256:one", find: longLine, replace: "y".repeat(300) },
      ]),
    );
    expect(long[0]).toBe(`src/${longLine}.ts (+1 -1)`);
    expect(long[1]).toBe(`- ${longLine}`);
    expect(long[2]).toBe(`+ ${"y".repeat(300)}`);
    expect(long.join("\n")).not.toContain("…");
  });

  it("still honours explicitly supplied card limits", () => {
    const changes = Array.from({ length: 4 }, (_, index) => ({
      relativePath: `src/file-${index}.ts`,
      expectedSha256: "sha256:one",
      find: "1\n2\n3\n4\n5\n6",
      replace: "one\n2\n3\n4\n5\n6",
    }));
    const lines = buildToolCard("apply_patch", patchArguments(changes), { maxChanges: 2, maxDiffLinesPerSide: 2, maxLineChars: 20 });
    expect(lines.filter((line) => line === "⋮")).toHaveLength(1);
    expect(lines).toContain("- 1");
    expect(lines).toContain("- … 4 more line(s)");
    expect(lines.at(-1)).toBe("… 2 more file(s)");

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

  it("ignores malformed and non-object arguments, while parsing very large valid arguments", () => {
    expect(buildToolCard("apply_patch", "not json")).toEqual([]);
    expect(buildToolCard("apply_patch", JSON.stringify(["changes"]))).toEqual([]);
    expect(buildToolCard("apply_patch", JSON.stringify(null))).toEqual([]);
    expect(buildToolCard("apply_patch", JSON.stringify({ changes: [], padding: "x".repeat(40_000) }))).toEqual([]);

    const content = Array.from({ length: 600 }, (_, index) => `line ${index} ${"z".repeat(80)}`).join("\n");
    const huge = JSON.stringify({ changes: [{ op: "create", relativePath: "src/big.ts", content }] });
    expect(huge.length).toBeGreaterThan(32_768);
    const lines = buildToolCard("apply_patch", huge);
    expect(lines[0]).toBe("src/big.ts (+600 -0)");
    expect(lines).toHaveLength(601);
    expect(lines.at(-1)).toBe(`+ line 599 ${"z".repeat(80)}`);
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

  it("renders explicit update ops like legacy find/replace changes", () => {
    const lines = buildToolCard(
      "apply_patch",
      patchArguments([
        { op: "update", relativePath: "src/a.ts", expectedSha256: "sha256:one", find: "hello", replace: "hi" },
      ]),
    );

    expect(lines).toEqual(["src/a.ts (+1 -1)", "- hello", "+ hi"]);
  });

  it("renders create ops as added-line previews", () => {
    const lines = buildToolCard(
      "apply_patch",
      patchArguments([{ op: "create", relativePath: "src/new.ts", content: "first\nsecond\nthird" }]),
    );

    expect(lines).toEqual(["src/new.ts (+3 -0)", "+ first", "+ second", "+ third"]);
  });

  it("renders delete ops as removal summaries", () => {
    const lines = buildToolCard(
      "apply_patch",
      patchArguments([{ op: "delete", relativePath: "src/old.ts", expectedSha256: "sha256:one" }]),
    );

    expect(lines).toEqual(["src/old.ts (deleted)"]);
  });

  it("renders move ops as path transitions", () => {
    const lines = buildToolCard(
      "apply_patch",
      patchArguments([
        { op: "move", relativePath: "src/a.ts", expectedSha256: "sha256:one", destinationPath: "src/b.ts" },
      ]),
    );

    expect(lines).toEqual(["src/a.ts → src/b.ts (moved)"]);
  });

  it("renders mixed operations in order with dividers", () => {
    const lines = buildToolCard(
      "apply_patch",
      patchArguments([
        { op: "update", relativePath: "a.ts", find: "old", replace: "new" },
        { op: "create", relativePath: "b.ts", content: "one\ntwo" },
        { op: "delete", relativePath: "c.ts", expectedSha256: "sha256:one" },
        { op: "move", relativePath: "d.ts", expectedSha256: "sha256:one", destinationPath: "e.ts" },
      ]),
      { maxChanges: 10 },
    );

    expect(lines).toEqual([
      "a.ts (+1 -1)",
      "- old",
      "+ new",
      "⋮",
      "b.ts (+2 -0)",
      "+ one",
      "+ two",
      "⋮",
      "c.ts (deleted)",
      "⋮",
      "d.ts → e.ts (moved)",
    ]);
  });

  it("bounds create previews and move paths", () => {
    const created = buildToolCard(
      "apply_patch",
      patchArguments([{ op: "create", relativePath: "src/new.ts", content: "1\n2\n3\n4" }]),
      { maxDiffLinesPerSide: 2, maxLineChars: 40 },
    );
    expect(created).toEqual(["src/new.ts (+4 -0)", "+ 1", "+ 2", "+ … 2 more line(s)"]);

    const moved = buildToolCard(
      "apply_patch",
      patchArguments([
        { op: "move", relativePath: "x".repeat(40), destinationPath: "y".repeat(40) },
      ]),
      { maxLineChars: 20 },
    );
    expect(moved).toHaveLength(1);
    expect(moved[0]).toBe(`${"x".repeat(20)}…`);
  });

  it("degrades safely for unknown ops and missing fields", () => {
    expect(buildToolCard("apply_patch", patchArguments([{ op: "bogus", relativePath: "x.ts" }]))).toEqual([
      "x.ts (+0 -0)",
    ]);
    expect(buildToolCard("apply_patch", patchArguments([{ op: "create", relativePath: "empty.ts" }]))).toEqual([
      "empty.ts (+0 -0)",
    ]);
    expect(buildToolCard("apply_patch", patchArguments([{ op: "delete" }, { op: "move" }]))).toEqual([]);
    expect(buildToolCard("apply_patch", patchArguments([{ op: "move", relativePath: "a.ts" }]))).toEqual([
      "a.ts (moved)",
    ]);
    expect(buildToolCard("apply_patch", patchArguments([{ op: "move", destinationPath: "b.ts" }]))).toEqual([
      "b.ts (moved)",
    ]);
  });
});

describe("buildToolInputLines", () => {
  it("returns no extra lines when the folded summary already carries the full input", () => {
    expect(buildToolInputLines("read_file", JSON.stringify({ path: "prompt.txt" }))).toEqual([]);
    expect(buildToolInputLines("shell", JSON.stringify({ command: "npm", args: ["test"] }))).toEqual([]);
    expect(buildToolInputLines("apply_patch", patchArguments([{ relativePath: "a.ts", find: "x", replace: "y" }]))).toEqual([]);
  });

  it("restores complete commands, paths, queries and arguments clipped in the summary", () => {
    const longPath = `${"dir/".repeat(40)}file.ts`;
    expect(summarizeToolArguments("read_file", JSON.stringify({ path: longPath })).summary).toMatch(/…$/);
    expect(buildToolInputLines("read_file", JSON.stringify({ path: longPath }))).toEqual([`path: ${longPath}`]);

    const longCommand = `echo ${"a".repeat(200)}`;
    const shellArgs = JSON.stringify({ command: "echo", args: ["a".repeat(200)] });
    expect(summarizeToolArguments("shell", shellArgs).summary).toMatch(/…$/);
    expect(buildToolInputLines("shell", shellArgs)).toEqual([`command: ${longCommand}`]);

    const longQuery = `needle ${"q".repeat(200)}`;
    const searchArgs = JSON.stringify({ query: longQuery, pattern: "p+" });
    expect(buildToolInputLines("search_text", searchArgs)).toEqual([`query: ${longQuery}`, "pattern: p+"]);

    const mcpArgs = JSON.stringify({ url: "https://example.com", body: "x".repeat(200) });
    expect(buildToolInputLines("mcp__server__tool", mcpArgs)).toEqual([`arguments: ${mcpArgs}`]);
    expect(buildToolInputLines("custom_tool", JSON.stringify({ value: 1 })))
      .toEqual([`arguments: ${JSON.stringify({ value: 1 })}`]);
  });

  it("exposes malformed or oversized arguments and sanitises control characters", () => {
    expect(buildToolInputLines("apply_patch", "not json")).toEqual(["arguments: not json"]);
    expect(buildToolInputLines("read_file", JSON.stringify({ path: `a\u0000b/${"x".repeat(200)}` })))
      .toEqual([`path: a b/${"x".repeat(200)}`]);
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

  it("keeps the single update summary format for legacy and explicit update ops", () => {
    expect(summarizeToolArguments("apply_patch", JSON.stringify({
      changes: [{ relativePath: "a.ts", expectedSha256: "sha256:one", find: "one\ntwo", replace: "uno" }],
    }))).toEqual({ summary: "1 file (+1 -2)", command: false });
    expect(summarizeToolArguments("apply_patch", JSON.stringify({
      changes: [{ op: "update", relativePath: "a.ts", expectedSha256: "sha256:one", find: "one\ntwo", replace: "uno" }],
    }))).toEqual({ summary: "1 file (+1 -2)", command: false });
  });

  it("counts create, delete and move ops for apply_patch", () => {
    expect(summarizeToolArguments("apply_patch", JSON.stringify({
      changes: [{ op: "create", relativePath: "new.ts", content: "a\nb\nc" }],
    }))).toEqual({ summary: "1 file (+3 -0)", command: false });
    expect(summarizeToolArguments("apply_patch", JSON.stringify({
      changes: [{ op: "delete", relativePath: "old.ts", expectedSha256: "sha256:one" }],
    }))).toEqual({ summary: "1 file (+0 -1)", command: false });
    expect(summarizeToolArguments("apply_patch", JSON.stringify({
      changes: [{ op: "move", relativePath: "a.ts", expectedSha256: "sha256:one", destinationPath: "b.ts" }],
    }))).toEqual({ summary: "1 file (+0 -0, 1 moved)", command: false });
  });

  it("counts mixed apply_patch ops and degrades safely on malformed entries", () => {
    const mixed = summarizeToolArguments("apply_patch", JSON.stringify({
      changes: [
        { op: "update", relativePath: "a.ts", find: "one\ntwo", replace: "uno" },
        { op: "create", relativePath: "b.ts", content: "x\ny" },
        { op: "delete", relativePath: "c.ts", expectedSha256: "sha256:one" },
        { op: "move", relativePath: "d.ts", expectedSha256: "sha256:one", destinationPath: "e.ts" },
      ],
    }));
    expect(mixed).toEqual({ summary: "4 files (+3 -3, 1 moved)", command: false });

    expect(summarizeToolArguments("apply_patch", JSON.stringify({
      changes: [{ op: "bogus", relativePath: "a.ts" }, { op: "create" }, null],
    }))).toEqual({ summary: "3 files (+0 -0)", command: false });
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
