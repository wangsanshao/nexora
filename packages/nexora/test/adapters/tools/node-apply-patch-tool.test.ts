import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createNodeApplyPatchTool } from "../../../src/adapters/tools/node-apply-patch-tool.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { ToolExecutionFailedError, ToolExecutionUncertainError, executeToolWithEnvelope } from "../../../src/application/tools/tool-execution-envelope.js";

async function execute(tool: ReturnType<typeof createNodeApplyPatchTool>, input: Parameters<typeof tool.execute>[0], context: Parameters<typeof tool.execute>[1]) {
  try { return await tool.execute(input, { ...context, metadataLossApproved: true }); } catch (error) {
    if (error instanceof ToolExecutionFailedError || error instanceof ToolExecutionUncertainError) return error.output;
    throw error;
  }
}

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

// ADR-0021: the patch backend preserves exact POSIX mode/ownership and fails closed
// before the first rename when directory sync or POSIX metadata is unavailable.
describe.runIf(process.platform !== "win32")("createNodeApplyPatchTool", () => {
  it("applies a single LF replacement patch", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    const result = await execute(tool, change("a.txt", digest("hello\nworld\n")), { signal: new AbortController().signal });

    expect(result).toMatchObject({ status: "committed", files: [{ relativePath: "src/a.txt", outcome: "committed" }] });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nnexora\n");
    expect(statSync(path.join(root, "src", "a.txt")).mode & 0o777).toBe(0o644);
  });

  it("applies multiple replacement patches", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    const result = await execute(tool, {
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

    await execute(tool, change("a.txt", digest("hello\r\nworld\r\n")), { signal: new AbortController().signal });

    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\r\nnexora\r\n");
  });

  it("rejects preimage mismatch and invalid hunks without writing", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    await expect(execute(tool, change("a.txt", digest("wrong")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "preimage_mismatch" } });
    await expect(execute(tool, change("a.txt", digest("hello\nworld\n"), "missing", "x"), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "find_not_found" } });
    writeFileSync(path.join(root, "src", "a.txt"), "x x\n");
    await expect(execute(tool, change("a.txt", digest("x x\n"), "x", "y"), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "find_not_unique" } });
  });

  it("preflights every file before writing any target", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    await expect(execute(tool, {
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

    await expect(execute(tool, {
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

    await expect(execute(tool, change("/absolute", digest("")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "absolute_path_not_allowed" } });
    await expect(execute(tool, change("../../escape", digest("")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "path_outside_workspace" } });
    await expect(execute(tool, change("link/file.txt", digest("")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "symlink_not_allowed" } });
    await expect(execute(tool, change("hard.txt", digest("hello\nworld\n")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "hard_link_not_allowed" } });
    await expect(execute(tool, change(".", digest("")), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "not_regular_file" } });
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

    const result = await execute(tool, {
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

    const result = await execute(tool, {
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

    await expect(execute(tool, change("a.txt", digest("a\0b"), "a", "x"), { signal: new AbortController().signal })).resolves.toMatchObject({
      status: "failed_before_commit",
      error: { code: "binary_not_allowed" },
    });
    expect(readFileSync(path.join(root, "src", "a.txt"))).toEqual(Buffer.from([0x61, 0x00, 0x62]));
  });

  it("rejects oversized postimage", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", maxPostimageBytes: 8 });

    await expect(execute(tool, change("a.txt", digest("hello\nworld\n"), "world", "very large"), { signal: new AbortController().signal })).resolves.toMatchObject({ error: { code: "postimage_too_large" } });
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

  it("requires independent metadata-loss approval, including direct execution", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const input = change("a.txt", digest("hello\nworld\n"));
    const signal = new AbortController().signal;
    const binding = await tool.prepareIntentBinding!(input, { signal });
    expect(binding.metadataLoss).toEqual(["acl", "xattr", "timestamps", "windowsSecurityDescriptor"]);
    expect(binding.preconditions).toMatchObject({ metadataLoss: binding.metadataLoss });
    await expect(binding.execute!({ signal })).rejects.toMatchObject({ code: "metadata_loss_approval_required" });
    await expect(tool.execute(input, { signal })).rejects.toMatchObject({ code: "metadata_loss_approval_required" });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nworld\n");
    expect(existsSync(path.join(root, ".nexora-patch-registry"))).toBe(false);
  });

  it.each(["$&", "$$", "$`", "$'", "$1", "$&$$$`$'"])("applies replacement %s literally", async (replace) => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    await execute(tool, change("a.txt", digest("hello\nworld\n"), "world", replace), { signal: new AbortController().signal });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe(`hello\n${replace}\n`);
  });

  it.each([
    [Buffer.from([0xef, 0xbb, 0xbf, 0x61]), "bom_not_allowed"],
    [Buffer.from([0xc3, 0x28]), "invalid_utf8"],
    [Buffer.from("a\rb"), "mixed_newlines_not_allowed"],
    [Buffer.from("a\r\nb\n"), "mixed_newlines_not_allowed"],
  ])("rejects unsupported raw bytes before any temp write", async (bytes, code) => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "a.txt"), bytes);
    const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as `sha256:${string}`;
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    await expect(execute(tool, change("a.txt", hash, "a", "b"), { signal: new AbortController().signal })).resolves.toMatchObject({ status: "failed_before_commit", error: { code } });
    expect(readFileSync(path.join(root, "src", "a.txt"))).toEqual(bytes);
    expect(existsSync(path.join(root, ".nexora-patch-registry"))).toBe(false);
  });

  it("normalizes LF hunks to the original CRLF convention", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "a.txt"), "hello\r\nworld\r\n");
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    await execute(tool, change("a.txt", digest("hello\r\nworld\r\n"), "hello\nworld", "one\ntwo\nthree"), { signal: new AbortController().signal });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("one\r\ntwo\r\nthree\r\n");
  });

  it("binds the approved postimage instead of mutable input or a newly resolved plan", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const input = change("a.txt", digest("hello\nworld\n"));
    const signal = new AbortController().signal;
    const binding = await tool.prepareIntentBinding!(input, { signal });
    input.changes[0]!.replace = "different";
    await binding.execute!({ signal, metadataLossApproved: true });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nnexora\n");
    await expect(binding.execute!({ signal, metadataLossApproved: true })).rejects.toMatchObject({ code: "patch_binding_consumed" });
  });

  it("rechecks mode before publication", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", hooks: {
      beforePublish() { chmodSync(path.join(root, "src", "a.txt"), 0o600); },
    } });
    await expect(execute(tool, change("a.txt", digest("hello\nworld\n")), { signal: new AbortController().signal })).resolves.toMatchObject({ status: "failed_before_commit", error: { code: "file_metadata_changed" } });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nworld\n");
  });

  it("preflights directory sync before the first rename", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", hooks: {
      beforeDirectorySync({ phase }) { if (phase === "preflight") throw new Error("sync unavailable"); },
    } });
    await expect(execute(tool, change("a.txt", digest("hello\nworld\n")), { signal: new AbortController().signal })).resolves.toMatchObject({ status: "failed_before_commit" });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nworld\n");
    expect(existsSync(path.join(root, ".nexora-patch-registry"))).toBe(false);
  });

  it("reports sync failure after the first rename as uncertain and partially applied", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", hooks: {
      beforeDirectorySync({ phase }) { if (phase === "published") throw new Error("sync failed after rename"); },
    } });
    const signal = new AbortController().signal;
    const envelope = await executeToolWithEnvelope({ input: change("a.txt", digest("hello\nworld\n")), signal,
      execute: (input, context) => tool.execute(input, { ...context, metadataLossApproved: true }),
    });
    expect(envelope).toMatchObject({ status: "uncertain", output: { status: "partially_applied", files: [{ outcome: "rolled_back_with_metadata_limits" }] } });
  });

  it("rejects rollback over a same-content new inode", async () => {
    const root = workspace();
    const target = path.join(root, "src", "a.txt");
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", hooks: {
      afterCommit({ index }) {
        if (index !== 0) return;
        const replacement = path.join(root, "src", "replacement");
        writeFileSync(replacement, "hello\nnexora\n");
        renameSync(replacement, target);
      },
      beforeCommit({ index }) { if (index === 1) throw new Error("later failure"); },
    } });
    const input = { changes: [change("a.txt", digest("hello\nworld\n")).changes[0]!, change("b.txt", digest("goodbye\nworld\n")).changes[0]!] };
    await expect(execute(tool, input, { signal: new AbortController().signal })).resolves.toMatchObject({ status: "partially_applied", files: [{ outcome: "rollback_failed" }, { outcome: "failed" }] });
    expect(readFileSync(target, "utf8")).toBe("hello\nnexora\n");
  });

  it("returns a non-ok envelope for known preflight failures", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    await expect(executeToolWithEnvelope({ input: change("a.txt", digest("wrong")), signal: new AbortController().signal, execute: tool.execute })).resolves.toMatchObject({ status: "error", output: { status: "failed_before_commit", error: { code: "preimage_mismatch" } } });
    expect(() => tool.input.parse({ ...change("a.txt", digest("wrong")), unexpected: true })).toThrow("unknown");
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
