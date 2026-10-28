import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createNodeSearchTextTool } from "../../../src/adapters/tools/node-search-text-tool.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-search-text-"));
  mkdirSync(path.join(root, "src", "nested"), { recursive: true });
  writeFileSync(path.join(root, "src", "a.txt"), "alpha\nbeta\nalpha again");
  writeFileSync(path.join(root, "src", "nested", "b.txt"), "gamma\nalpha nested");
  return root;
}

describe("createNodeSearchTextTool", () => {
  it("searches literal text through ToolRegistry snapshot", async () => {
    const root = workspace();
    const registry = new ToolRegistry();
    registry.register(createNodeSearchTextTool({ workspaceRoot: root, cwd: "src" }));
    const tool = registry.snapshot().resolve("search_text")!;

    expect(tool).toMatchObject({ sideEffect: "read", backend: { kind: "file", revision: "node-file:v1" } });
    await expect(tool.execute({ path: ".", query: "alpha" }, { signal: new AbortController().signal })).resolves.toEqual({
      matches: [
        { path: "src/a.txt", line: 1, preview: "alpha" },
        { path: "src/a.txt", line: 3, preview: "alpha again" },
        { path: "src/nested/b.txt", line: 2, preview: "alpha nested" },
      ],
      truncated: false,
    });
  });

  it("binds search directory realpath for intent revalidation", async () => {
    const root = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-search-outside-"));
    const tool = createNodeSearchTextTool({ workspaceRoot: root, cwd: "src" });
    const binding = await Promise.resolve(tool.prepareIntentBinding?.({ path: ".", query: "alpha" }, { signal: new AbortController().signal }));

    expect(binding?.preconditions).toMatchObject({ kind: "workspace_directory", relativePath: "src" });
    rmSync(path.join(root, "src"), { recursive: true, force: true });
    symlinkSync(outside, path.join(root, "src"), "dir");
    expect(() => binding?.revalidate(new AbortController().signal)).toThrow("symlinks are not allowed");
  });

  it("rejects symlink and hard-link content reads", async () => {
    const symlinkRoot = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-search-outside-"));
    symlinkSync(outside, path.join(symlinkRoot, "src", "link"), "dir");
    const symlinkTool = createNodeSearchTextTool({ workspaceRoot: symlinkRoot, cwd: "src" });
    await expect(symlinkTool.execute({ path: "link", query: "alpha" }, { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "symlink_not_allowed" } });

    const hardlinkRoot = workspace();
    linkSync(path.join(hardlinkRoot, "src", "a.txt"), path.join(hardlinkRoot, "src", "hard.txt"));
    const hardlinkTool = createNodeSearchTextTool({ workspaceRoot: hardlinkRoot, cwd: "src" });
    await expect(hardlinkTool.execute({ path: ".", query: "alpha" }, { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "hard_link_not_allowed" } });
  });

  it("rejects unknown fields and yields for cancellable text scanning", async () => {
    const root = workspace();
    const tool = createNodeSearchTextTool({ workspaceRoot: root, cwd: "src" });
    expect(() => tool.input.parse({ path: ".", query: "alpha", extra: true })).toThrow("unknown");
    writeFileSync(path.join(root, "src", "a.txt"), "no match\n".repeat(1000));
    const controller = new AbortController();
    const execution = tool.execute({ path: ".", query: "absent" }, { signal: controller.signal });
    setImmediate(() => controller.abort(new Error("search cancelled")));
    await expect(execution).rejects.toThrow("search cancelled");
  });

  it("honors match and scan limits", async () => {
    const root = workspace();
    const limitedMatches = createNodeSearchTextTool({ workspaceRoot: root, cwd: "src", maxMatches: 1 });
    await expect(limitedMatches.execute({ path: ".", query: "alpha" }, { signal: new AbortController().signal })).resolves.toMatchObject({
      matches: [{ path: "src/a.txt", line: 1 }],
      truncated: true,
    });

    const limitedScan = createNodeSearchTextTool({ workspaceRoot: root, cwd: "src", maxScanBytes: 1 });
    await expect(limitedScan.execute({ path: ".", query: "alpha" }, { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "scan_limit_exceeded" } });
  });
});
