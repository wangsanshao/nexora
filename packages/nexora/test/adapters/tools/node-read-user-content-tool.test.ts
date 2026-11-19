import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createNodeReadUserContentTool } from "../../../src/adapters/tools/node-read-user-content-tool.js";
import { createNodeReadFileTool } from "../../../src/adapters/tools/node-read-file-tool.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-user-content-"));
  const home = path.join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const nexora = path.join(home, ".nexora");
  mkdirSync(nexora, { mode: 0o700 });
  mkdirSync(path.join(nexora, "skills"), { mode: 0o700 });
  mkdirSync(path.join(nexora, "skills", "demo"), { mode: 0o700 });
  writeFileSync(path.join(nexora, "skills", "demo", "SKILL.md"), "# Demo\nskill body");
  mkdirSync(path.join(nexora, "commands"), { mode: 0o700 });
  writeFileSync(path.join(nexora, "commands", "review.md"), "# Review\ncommand body");
  writeFileSync(path.join(nexora, "config.jsonc"), '{"provider":"openai"}', { mode: 0o600 });
  const outside = mkdtempSync(path.join(tmpdir(), "nexora-user-content-outside-"));
  writeFileSync(path.join(outside, "secret.md"), "secret");
  return { home, nexora, outside };
}

describe("createNodeReadUserContentTool", () => {
  it("reads a skill SKILL.md and a command file relative to ~/.nexora", async () => {
    const { home } = fixture();
    const tool = createNodeReadUserContentTool({ homeDirectory: home });
    const signal = new AbortController().signal;

    await expect(tool.execute({ path: "skills/demo/SKILL.md" }, { signal })).resolves.toEqual({
      content: "# Demo\nskill body",
      path: "skills/demo/SKILL.md",
    });
    await expect(tool.execute({ path: "commands/review.md" }, { signal })).resolves.toEqual({
      content: "# Review\ncommand body",
      path: "commands/review.md",
    });
  });

  it("rejects path escapes and files outside the skills/commands whitelist", async () => {
    const { home, nexora, outside } = fixture();
    const tool = createNodeReadUserContentTool({ homeDirectory: home });
    const signal = new AbortController().signal;

    await expect(tool.execute({ path: "../config.jsonc" }, { signal })).resolves.toEqual({ error: { code: "path_not_allowed", path: "../config.jsonc" } });
    await expect(tool.execute({ path: "/absolute/config.jsonc" }, { signal })).resolves.toEqual({ error: { code: "path_not_allowed", path: "/absolute/config.jsonc" } });
    // config.jsonc sits next to skills/ and commands/ but is not whitelisted.
    await expect(tool.execute({ path: "config.jsonc" }, { signal })).resolves.toEqual({ error: { code: "path_not_allowed", path: "config.jsonc" } });
    // A symlink that points outside the two roots is refused.
    symlinkSync(path.join(outside, "secret.md"), path.join(nexora, "skills", "link.md"), "file");
    await expect(tool.execute({ path: "skills/link.md" }, { signal })).resolves.toEqual({ error: { code: "path_not_allowed", path: "skills/link.md" } });
    await expect(tool.execute({ path: "missing.md" }, { signal })).resolves.toEqual({ error: { code: "file_not_found", path: "missing.md" } });
  });

  it("rejects non-regular, oversized and non-UTF-8 files with stable codes", async () => {
    const { home, nexora } = fixture();
    const tool = createNodeReadUserContentTool({ homeDirectory: home });
    const signal = new AbortController().signal;

    await expect(tool.execute({ path: "skills" }, { signal })).resolves.toEqual({ error: { code: "not_regular_file", path: "skills" } });

    writeFileSync(path.join(nexora, "commands", "big.md"), "x".repeat(64));
    const small = createNodeReadUserContentTool({ homeDirectory: home, maxBytes: 16 });
    await expect(small.execute({ path: "commands/big.md" }, { signal })).resolves.toEqual({ error: { code: "too_large", path: "commands/big.md" } });

    writeFileSync(path.join(nexora, "commands", "bad.md"), Buffer.from([0xff, 0xfe, 0xfd]));
    await expect(tool.execute({ path: "commands/bad.md" }, { signal })).resolves.toEqual({ error: { code: "not_utf8", path: "commands/bad.md" } });
  });

  it("registers as a read-only file tool in the visible tool set", () => {
    const { home } = fixture();
    const registry = new ToolRegistry();
    registry.register(createNodeReadUserContentTool({ homeDirectory: home }));
    const snapshot = registry.snapshot();

    expect(snapshot.entries.map((entry) => entry.name)).toEqual(["read_user_content"]);
    expect(snapshot.visibleSpecs).toEqual([{
      name: "read_user_content",
      description: expect.any(String),
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    }]);
    const tool = snapshot.resolve("read_user_content")!;
    expect(tool).toMatchObject({
      sideEffect: "read",
      backend: { kind: "file", revision: "node-file:v1" },
      concurrency: "parallel-safe",
    });
    expect(tool.duplicateExecutionGuard).toBeUndefined();
  });

  it("keeps read_file restricted to the workspace, independent of read_user_content", async () => {
    const { home, nexora } = fixture();
    const workspace = mkdtempSync(path.join(tmpdir(), "nexora-user-content-workspace-"));
    const registry = new ToolRegistry();
    registry.register(createNodeReadFileTool({ workspaceRoot: workspace, cwd: "." }));
    registry.register(createNodeReadUserContentTool({ homeDirectory: home }));
    const signal = new AbortController().signal;
    const readFile = registry.snapshot().resolve("read_file")!;
    const readUser = registry.snapshot().resolve("read_user_content")!;

    // read_file cannot reach user content: absolute paths are refused outright.
    await expect(readFile.execute({ path: path.join(nexora, "config.jsonc") }, { signal }))
      .resolves.toEqual({ error: { code: "absolute_path_not_allowed", path: path.join(nexora, "config.jsonc") } });
    // read_user_content cannot reach workspace files.
    await expect(readUser.execute({ path: path.join(workspace, "note.txt") }, { signal }))
      .resolves.toMatchObject({ error: { code: "path_not_allowed" } });
  });
});
