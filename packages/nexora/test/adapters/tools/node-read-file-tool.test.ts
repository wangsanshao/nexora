import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createNodeReadFileTool } from "../../../src/adapters/tools/node-read-file-tool.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { executeToolWithEnvelope } from "../../../src/application/tools/tool-execution-envelope.js";

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-node-read-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.txt"), "hello 世界");
  return root;
}

describe("createNodeReadFileTool", () => {
  it("reads UTF-8 files through ToolRegistry snapshot", async () => {
    const root = workspace();
    const registry = new ToolRegistry();
    registry.register(createNodeReadFileTool({ workspaceRoot: root, cwd: "src" }));
    const tool = registry.snapshot().resolve("read_file");

    expect(tool).toMatchObject({
      sideEffect: "read",
      backend: { kind: "file", revision: "node-file:v1" },
      concurrency: "parallel-safe",
    });
    await expect(tool?.execute({ path: "a.txt" }, { signal: new AbortController().signal })).resolves.toEqual({
      content: "hello 世界",
      path: "src/a.txt",
    });
  });

  it("binds file metadata for intent revalidation", async () => {
    const root = workspace();
    const tool = createNodeReadFileTool({ workspaceRoot: root, cwd: "src" });
    const binding = await Promise.resolve(tool.prepareIntentBinding?.({ path: "a.txt" }, { signal: new AbortController().signal }));

    expect(binding?.preconditions).toMatchObject({
      kind: "workspace_file",
      relativePath: "src/a.txt",
      sizeBytes: 12,
      nlink: 1,
    });
    writeFileSync(path.join(root, "src", "a.txt"), "changed");
    expect(() => binding?.revalidate(new AbortController().signal)).toThrow("metadata changed");
  });

  it("returns stable errors for unsafe paths", async () => {
    const root = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-outside-"));
    writeFileSync(path.join(outside, "secret.txt"), "secret");
    symlinkSync(outside, path.join(root, "src", "link"), "dir");
    linkSync(path.join(root, "src", "a.txt"), path.join(root, "src", "hard.txt"));
    const tool = createNodeReadFileTool({ workspaceRoot: root, cwd: "src" });
    const signal = new AbortController().signal;

    await expect(tool.execute({ path: "/absolute" }, { signal })).resolves.toMatchObject({ error: { code: "absolute_path_not_allowed" } });
    await expect(tool.execute({ path: "../../secret" }, { signal })).resolves.toMatchObject({ error: { code: "path_outside_workspace" } });
    await expect(tool.execute({ path: "link/secret.txt" }, { signal })).resolves.toMatchObject({ error: { code: "symlink_not_allowed" } });
    await expect(tool.execute({ path: "hard.txt" }, { signal })).resolves.toMatchObject({ error: { code: "hard_link_not_allowed" } });
    await expect(tool.execute({ path: "." }, { signal })).resolves.toMatchObject({ error: { code: "not_regular_file" } });
    await expect(tool.execute({ path: "missing.txt" }, { signal })).resolves.toMatchObject({ error: { code: "not_found" } });
  });

  it("enforces file size and output envelope limits", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "large.txt"), "123456");
    const sizeTool = createNodeReadFileTool({ workspaceRoot: root, cwd: "src", maxBytes: 5 });

    await expect(sizeTool.execute({ path: "large.txt" }, { signal: new AbortController().signal })).resolves.toMatchObject({
      error: { code: "file_too_large" },
    });

    const capTool = createNodeReadFileTool({
      workspaceRoot: root,
      cwd: "src",
      outputLimits: {
        maxDepth: 4,
        maxArrayItems: 4,
        maxObjectEntries: 4,
        maxStringBytes: 4,
        maxNodes: 16,
        maxTotalBytes: 64,
      },
    });
    await expect(executeToolWithEnvelope({
      input: { path: "a.txt" },
      execute: capTool.execute,
      signal: new AbortController().signal,
      outputLimits: capTool.outputLimits!,
    })).resolves.toMatchObject({ status: "error", output: { error: { code: "tool_output_exceeded" } } });
  });
});
