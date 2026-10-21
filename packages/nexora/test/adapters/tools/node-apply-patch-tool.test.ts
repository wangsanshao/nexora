import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createNodeApplyPatchTool } from "../../../src/adapters/tools/node-apply-patch-tool.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-apply-patch-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.txt"), "hello\nworld\n");
  writeFileSync(path.join(root, "src", "b.txt"), "goodbye\nworld\n");
  return root;
}

function digest(text: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")}`;
}

function change(relativePath: string, expectedSha256: `sha256:${string}`, find = "world", replace = "nexora") {
  return { changes: [{ relativePath, expectedSha256, find, replace }] };
}

describe("createNodeApplyPatchTool", () => {
  it("applies a single LF replacement patch", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    const result = await tool.execute(change("a.txt", digest("hello\nworld\n")), { signal: new AbortController().signal });

    expect(result).toMatchObject({ status: "committed", files: [{ relativePath: "src/a.txt", outcome: "committed" }] });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nnexora\n");
    expect(statSync(path.join(root, "src", "a.txt")).mode & 0o777).toBe(0o644);
  });

  it("applies multiple replacement patches", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    const result = await tool.execute({
      changes: [
        { relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), find: "world", replace: "nexora" },
        { relativePath: "b.txt", expectedSha256: digest("goodbye\nworld\n"), find: "world", replace: "agent" },
      ],
    }, { signal: new AbortController().signal });

    expect(result).toMatchObject({
      status: "committed",
      files: [
        { relativePath: "src/a.txt", outcome: "committed" },
        { relativePath: "src/b.txt", outcome: "committed" },
      ],
    });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nnexora\n");
    expect(readFileSync(path.join(root, "src", "b.txt"), "utf8")).toBe("goodbye\nagent\n");
  });

  it("preserves CRLF content", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "a.txt"), "hello\r\nworld\r\n");
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    await tool.execute(change("a.txt", digest("hello\r\nworld\r\n")), { signal: new AbortController().signal });

    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\r\nnexora\r\n");
  });

  it("rejects preimage mismatch and invalid hunks without writing", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    await expect(tool.execute(change("a.txt", digest("wrong")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "preimage_mismatch" } });
    await expect(tool.execute(change("a.txt", digest("hello\nworld\n"), "missing", "x"), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "find_not_found" } });
    writeFileSync(path.join(root, "src", "a.txt"), "x x\n");
    await expect(tool.execute(change("a.txt", digest("x x\n"), "x", "y"), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "find_not_unique" } });
  });

  it("preflights every file before writing any target", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    await expect(tool.execute({
      changes: [
        { relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), find: "world", replace: "nexora" },
        { relativePath: "b.txt", expectedSha256: digest("wrong"), find: "world", replace: "agent" },
      ],
    }, { signal: new AbortController().signal })).resolves.toMatchObject({ status: "failed_before_commit", error: { code: "preimage_mismatch" } });

    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nworld\n");
    expect(readFileSync(path.join(root, "src", "b.txt"), "utf8")).toBe("goodbye\nworld\n");
  });

  it("rejects duplicate patch targets", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    await expect(tool.execute({
      changes: [
        { relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), find: "world", replace: "nexora" },
        { relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), find: "hello", replace: "hi" },
      ],
    }, { signal: new AbortController().signal })).resolves.toMatchObject({ status: "failed_before_commit", error: { code: "duplicate_target" } });
  });

  it("rejects unsafe targets", async () => {
    const root = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-patch-outside-"));
    symlinkSync(outside, path.join(root, "src", "link"), "dir");
    linkSync(path.join(root, "src", "a.txt"), path.join(root, "src", "hard.txt"));
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    await expect(tool.execute(change("/absolute", digest("")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "absolute_path_not_allowed" } });
    await expect(tool.execute(change("../../escape", digest("")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "path_outside_workspace" } });
    await expect(tool.execute(change("link/file.txt", digest("")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "symlink_not_allowed" } });
    await expect(tool.execute(change("hard.txt", digest("hello\nworld\n")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "hard_link_not_allowed" } });
    await expect(tool.execute(change(".", digest("")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "not_regular_file" } });
  });

  it("rolls back committed files in reverse order after a later failure", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({
      workspaceRoot: root,
      cwd: "src",
      hooks: {
        beforeCommit({ index }) {
          if (index === 1) throw new Error("second commit failed");
        },
      },
    });

    const result = await tool.execute({
      changes: [
        { relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), find: "world", replace: "nexora" },
        { relativePath: "b.txt", expectedSha256: digest("goodbye\nworld\n"), find: "world", replace: "agent" },
      ],
    }, { signal: new AbortController().signal });

    expect(result).toMatchObject({
      status: "partially_applied",
      files: [
        { relativePath: "src/a.txt", outcome: "rolled_back_with_metadata_limits" },
        { relativePath: "src/b.txt", outcome: "failed" },
      ],
    });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nworld\n");
    expect(readFileSync(path.join(root, "src", "b.txt"), "utf8")).toBe("goodbye\nworld\n");
  });

  it("reports rollback_failed without overwriting user edits", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({
      workspaceRoot: root,
      cwd: "src",
      hooks: {
        afterCommit({ index }) {
          if (index === 0) writeFileSync(path.join(root, "src", "a.txt"), "user edit\n");
        },
        beforeCommit({ index }) {
          if (index === 1) throw new Error("second commit failed");
        },
      },
    });

    const result = await tool.execute({
      changes: [
        { relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), find: "world", replace: "nexora" },
        { relativePath: "b.txt", expectedSha256: digest("goodbye\nworld\n"), find: "world", replace: "agent" },
      ],
    }, { signal: new AbortController().signal });

    expect(result).toMatchObject({
      status: "partially_applied",
      files: [
        { relativePath: "src/a.txt", outcome: "rollback_failed" },
        { relativePath: "src/b.txt", outcome: "failed" },
      ],
    });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("user edit\n");
    expect(readFileSync(path.join(root, "src", "b.txt"), "utf8")).toBe("goodbye\nworld\n");
  });

  it("rejects binary NUL content before writing", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "a.txt"), Buffer.from([0x61, 0x00, 0x62]));
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    await expect(tool.execute(change("a.txt", digest("a\0b"), "a", "x"), { signal: new AbortController().signal })).resolves.toMatchObject({
      status: "failed_before_commit",
      error: { code: "binary_not_allowed" },
    });
    expect(readFileSync(path.join(root, "src", "a.txt"))).toEqual(Buffer.from([0x61, 0x00, 0x62]));
  });

  it("rejects oversized postimage", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", maxPostimageBytes: 8 });

    await expect(tool.execute(change("a.txt", digest("hello\nworld\n"), "world", "very large"), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "postimage_too_large" } });
  });

  it("binds patch preimage metadata without storing file content", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const binding = await Promise.resolve(tool.prepareIntentBinding?.(change("a.txt", digest("hello\nworld\n")), { signal: new AbortController().signal }));

    expect(binding?.preconditions).toMatchObject({
      kind: "workspace_patch_preimages",
      files: [{
        kind: "workspace_patch_preimage",
        relativePath: "src/a.txt",
        sha256: digest("hello\nworld\n"),
        sizeBytes: 12,
      }],
    });
    expect(JSON.stringify(binding?.preconditions)).not.toContain("hello");
    writeFileSync(path.join(root, "src", "a.txt"), "changed\n");
    expect(() => binding?.revalidate(new AbortController().signal)).toThrow("preimage changed");
  });

  it("registers with write/exclusive metadata", () => {
    const root = workspace();
    const registry = new ToolRegistry();
    registry.register(createNodeApplyPatchTool({ workspaceRoot: root }));
    expect(registry.snapshot().resolve("apply_patch")).toMatchObject({
      sideEffect: "write",
      concurrency: "exclusive",
      backend: { kind: "file", revision: "node-file-patch:v2" },
    });
  });
});
