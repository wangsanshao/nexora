import { describe, expect, it } from "vitest";

import { buildToolCard } from "../../src/tui/cards.js";

function patchArguments(changes: readonly Record<string, unknown>[]): string {
  return JSON.stringify({ changes });
}

describe("buildToolCard", () => {
  it("renders a patch card with the path and a minimal diff", () => {
    const lines = buildToolCard(
      "apply_patch",
      patchArguments([
        { relativePath: "src/a.ts", expectedSha256: "sha256:one", find: "hello\nworld", replace: "hello\nnexora" },
      ]),
    );

    expect(lines).toEqual(["src/a.ts", "- hello", "- world", "+ hello", "+ nexora"]);
  });

  it("bounds files, diff lines and line length", () => {
    const changes = Array.from({ length: 4 }, (_, index) => ({
      relativePath: `src/file-${index}.ts`,
      expectedSha256: "sha256:one",
      find: "1\n2\n3\n4\n5\n6",
      replace: "one\n2\n3\n4\n5\n6",
    }));
    const lines = buildToolCard("apply_patch", patchArguments(changes));

    expect(lines[0]).toBe("src/file-0.ts");
    expect(lines).toContain("- … 2 more line(s)");
    expect(lines.at(-1)).toBe("… 1 more file(s)");
    expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(15);

    const long = buildToolCard(
      "apply_patch",
      patchArguments([{ relativePath: "src/a.ts", expectedSha256: "sha256:one", find: "x".repeat(400), replace: "y" }]),
      { maxLineChars: 20 },
    );
    expect(long[1]).toBe(`- ${"x".repeat(20)}…`);
  });

  it("renders command cards for command and program arguments", () => {
    expect(buildToolCard("shell", JSON.stringify({ command: "npm", args: ["test", "--watch"] }))).toEqual([
      "$ npm test --watch",
    ]);
    expect(buildToolCard("node_exec", JSON.stringify({ program: "node", args: ["-e", "1"] }))).toEqual([
      "$ node -e 1",
    ]);
  });

  it("returns no card for tools without a diff or command shape", () => {
    expect(buildToolCard("read_file", JSON.stringify({ path: "prompt.txt" }))).toEqual([]);
    expect(buildToolCard("list_files", JSON.stringify({}))).toEqual([]);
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
    expect(lines[0]).toBe("a b.ts");
    expect(lines[1]).toBe("- x y");
    expect(lines.join("\n")).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
  });

  it("handles changes that are not objects", () => {
    expect(buildToolCard("apply_patch", JSON.stringify({ changes: [null, 3, { relativePath: "b.ts" }] }))).toEqual([
      "b.ts",
    ]);
  });
});
