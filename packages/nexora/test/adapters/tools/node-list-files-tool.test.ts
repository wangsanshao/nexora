import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createNodeListFilesTool } from "../../../src/adapters/tools/node-list-files-tool.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-list-files-"));
  mkdirSync(path.join(root, "src", "nested"), { recursive: true });
  writeFileSync(path.join(root, "src", "a.txt"), "hello");
  writeFileSync(path.join(root, "src", "nested", "b.txt"), "world");
  return root;
}

describe("createNodeListFilesTool", () => {
  it("lists workspace entries with stable metadata", async () => {
    const root = workspace();
    const registry = new ToolRegistry();
    registry.register(createNodeListFilesTool({ workspaceRoot: root, cwd: "src" }));
    const tool = registry.snapshot().resolve("list_files")!;

    expect(tool).toMatchObject({ sideEffect: "read", backend: { kind: "file", revision: "node-file:v1" } });
    await expect(tool.execute({ path: ".", maxDepth: "2" }, { signal: new AbortController().signal })).resolves.toMatchObject({
      entries: [
        { path: "src/a.txt", type: "file", sizeBytes: 5 },
        { path: "src/nested", type: "directory" },
        { path: "src/nested/b.txt", type: "file", sizeBytes: 5 },
      ],
      truncated: false,
    });
  });

  it("binds directory realpath for intent revalidation", async () => {
    const root = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-list-outside-"));
    const tool = createNodeListFilesTool({ workspaceRoot: root, cwd: "src" });
    const binding = await Promise.resolve(tool.prepareIntentBinding?.({ path: "." }, { signal: new AbortController().signal }));

    expect(binding?.preconditions).toMatchObject({ kind: "workspace_directory", relativePath: "src" });
    rmSync(path.join(root, "src"), { recursive: true, force: true });
    symlinkSync(outside, path.join(root, "src"), "dir");
    expect(() => binding?.revalidate(new AbortController().signal)).toThrow("symlinks are not allowed");
  });

  it("rejects symlink traversal and honors limits", async () => {
    const root = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-list-outside-"));
    symlinkSync(outside, path.join(root, "src", "link"), "dir");
    const tool = createNodeListFilesTool({ workspaceRoot: root, cwd: "src", maxEntries: 10 });

    await expect(tool.execute({ path: "link" }, { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "symlink_not_allowed" } });
    // A link inside the tree is skipped; it must not fail the listing.
    await expect(tool.execute({ path: "." }, { signal: new AbortController().signal })).resolves.toMatchObject({
      entries: [
        { path: "src/a.txt" },
        { path: "src/nested" },
        { path: "src/nested/b.txt" },
      ],
    });

    // A tree larger than the entry cap is listed partially, not rejected.
    const limitedRoot = workspace();
    const limitedTool = createNodeListFilesTool({ workspaceRoot: limitedRoot, cwd: "src", maxEntries: 1 });
    const limited = await limitedTool.execute({ path: "." }, { signal: new AbortController().signal }) as { entries: unknown[]; truncated: boolean };
    expect(limited.truncated).toBe(true);
    expect(limited.entries).toHaveLength(1);
  });

  it("rejects fields excluded by its schema", () => {
    const tool = createNodeListFilesTool({ workspaceRoot: workspace() });
    expect(() => tool.input.parse({ path: ".", extra: "ignored" })).toThrow("unknown");
  });

  it("lists hard-link metadata without reading content", async () => {
    const root = workspace();
    linkSync(path.join(root, "src", "a.txt"), path.join(root, "src", "hard.txt"));
    const tool = createNodeListFilesTool({ workspaceRoot: root, cwd: "src" });
    const output = await tool.execute({ path: ".", maxDepth: "1" }, { signal: new AbortController().signal });

    expect(JSON.stringify(output)).toContain("hard.txt");
    expect(JSON.stringify(output)).not.toContain("hello");
  });
});
