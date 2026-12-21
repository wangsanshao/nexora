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

  it("creates files with temp+rename and supports empty content", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });

    const result = await execute(tool, {
      changes: [
        { op: "create", relativePath: "new.txt", content: "created\n" },
        { op: "create", relativePath: "empty.txt", content: "" },
      ],
    }, { signal: new AbortController().signal });

    expect(result).toMatchObject({
      status: "committed",
      files: [
        { op: "create", relativePath: "src/new.txt", outcome: "committed" },
        { op: "create", relativePath: "src/empty.txt", outcome: "committed" },
      ],
    });
    expect(readFileSync(path.join(root, "src", "new.txt"), "utf8")).toBe("created\n");
    expect(readFileSync(path.join(root, "src", "empty.txt"), "utf8")).toBe("");
    expect(statSync(path.join(root, "src", "new.txt")).mode & 0o777).toBe(0o644);
  });

  it("rejects invalid create targets, parents, size and encoding before writing", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const signal = new AbortController().signal;

    await expect(execute(tool, { changes: [{ op: "create", relativePath: "a.txt", content: "x" }] }, { signal }))
      .resolves.toMatchObject({ status: "failed_before_commit", error: { code: "target_exists" } });
    await expect(execute(tool, { changes: [{ op: "create", relativePath: "missing/new.txt", content: "x" }] }, { signal }))
      .resolves.toMatchObject({ status: "failed_before_commit", error: { code: "parent_not_found" } });
    await expect(execute(tool, { changes: [{ op: "create", relativePath: "../../escape.txt", content: "x" }] }, { signal }))
      .resolves.toMatchObject({ status: "failed_before_commit", error: { code: "path_outside_workspace" } });
    await expect(execute(tool, { changes: [{ op: "create", relativePath: "bom.txt", content: "\uFEFFx" }] }, { signal }))
      .resolves.toMatchObject({ error: { code: "bom_not_allowed" } });
    await expect(execute(tool, { changes: [{ op: "create", relativePath: "nul.txt", content: "a\0b" }] }, { signal }))
      .resolves.toMatchObject({ error: { code: "binary_not_allowed" } });
    await expect(execute(tool, { changes: [{ op: "create", relativePath: "surrogate.txt", content: "\ud800" }] }, { signal }))
      .resolves.toMatchObject({ error: { code: "invalid_utf8" } });

    const small = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", maxFileBytes: 8 });
    await expect(execute(small, { changes: [{ op: "create", relativePath: "too-large.txt", content: "0123456789" }] }, { signal }))
      .resolves.toMatchObject({ status: "failed_before_commit", error: { code: "postimage_too_large" } });
    expect(existsSync(path.join(root, "src", "too-large.txt"))).toBe(false);
    expect(existsSync(path.join(root, ".nexora-patch-registry"))).toBe(false);
  });

  it("deletes existing files and rejects mismatched or missing targets", async () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const signal = new AbortController().signal;

    await expect(execute(tool, { changes: [{ op: "delete", relativePath: "a.txt", expectedSha256: digest("wrong") }] }, { signal }))
      .resolves.toMatchObject({ status: "failed_before_commit", error: { code: "preimage_mismatch" } });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nworld\n");

    const result = await execute(tool, { changes: [{ op: "delete", relativePath: "a.txt", expectedSha256: digest("hello\nworld\n") }] }, { signal });
    expect(result).toMatchObject({ status: "committed", files: [{ op: "delete", relativePath: "src/a.txt", outcome: "committed" }] });
    expect(existsSync(path.join(root, "src", "a.txt"))).toBe(false);

    await expect(execute(tool, { changes: [{ op: "delete", relativePath: "a.txt", expectedSha256: digest("hello\nworld\n") }] }, { signal }))
      .resolves.toMatchObject({ status: "failed_before_commit", error: { code: "not_found" } });
  });

  it("moves files across directories and through same-directory renames", async () => {
    const root = workspace();
    mkdirSync(path.join(root, "src", "dest"));
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const signal = new AbortController().signal;

    const cross = await execute(tool, {
      changes: [{ op: "move", relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), destinationPath: "dest/a.txt" }],
    }, { signal });
    expect(cross).toMatchObject({
      status: "committed",
      files: [{ op: "move", relativePath: "src/a.txt", destinationPath: "src/dest/a.txt", outcome: "committed" }],
    });
    expect(existsSync(path.join(root, "src", "a.txt"))).toBe(false);
    expect(readFileSync(path.join(root, "src", "dest", "a.txt"), "utf8")).toBe("hello\nworld\n");

    const rename = await execute(tool, {
      changes: [{ op: "move", relativePath: "dest/a.txt", expectedSha256: digest("hello\nworld\n"), destinationPath: "renamed.txt" }],
    }, { signal });
    expect(rename).toMatchObject({ status: "committed", files: [{ op: "move", relativePath: "src/dest/a.txt", destinationPath: "src/renamed.txt", outcome: "committed" }] });
    expect(existsSync(path.join(root, "src", "dest", "a.txt"))).toBe(false);
    expect(readFileSync(path.join(root, "src", "renamed.txt"), "utf8")).toBe("hello\nworld\n");
  });

  it("rejects unsafe, conflicting and mismatched move targets", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "c.txt"), "move\n");
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const signal = new AbortController().signal;
    const hash = digest("move\n");

    await expect(execute(tool, { changes: [{ op: "move", relativePath: "c.txt", expectedSha256: digest("wrong"), destinationPath: "nope.txt" }] }, { signal }))
      .resolves.toMatchObject({ error: { code: "preimage_mismatch" } });
    await expect(execute(tool, { changes: [{ op: "move", relativePath: "c.txt", expectedSha256: hash, destinationPath: "a.txt" }] }, { signal }))
      .resolves.toMatchObject({ error: { code: "target_exists" } });
    await expect(execute(tool, { changes: [{ op: "move", relativePath: "c.txt", expectedSha256: hash, destinationPath: "../../escape.txt" }] }, { signal }))
      .resolves.toMatchObject({ error: { code: "path_outside_workspace" } });
    await expect(execute(tool, { changes: [{ op: "move", relativePath: "c.txt", expectedSha256: hash, destinationPath: "/absolute.txt" }] }, { signal }))
      .resolves.toMatchObject({ error: { code: "absolute_path_not_allowed" } });
    await expect(execute(tool, { changes: [{ op: "move", relativePath: "c.txt", expectedSha256: hash, destinationPath: "missing/c.txt" }] }, { signal }))
      .resolves.toMatchObject({ error: { code: "parent_not_found" } });
    await expect(execute(tool, {
      changes: [
        { op: "move", relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), destinationPath: "same.txt" },
        { op: "move", relativePath: "b.txt", expectedSha256: digest("goodbye\nworld\n"), destinationPath: "same.txt" },
      ],
    }, { signal })).resolves.toMatchObject({ status: "failed_before_commit", error: { code: "duplicate_target" } });
    expect(readFileSync(path.join(root, "src", "c.txt"), "utf8")).toBe("move\n");
  });

  it("applies mixed update, create, delete and move operations atomically with ordered hooks", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "c.txt"), "moved\n");
    mkdirSync(path.join(root, "src", "dest"));
    const events: string[] = [];
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", hooks: {
      beforeDirectorySync({ directory, phase }) { events.push(`sync:${phase}:${path.relative(root, directory).split(path.sep).join("/")}`); },
      beforeCommit({ index, op, relativePath }) { events.push(`commit:${index}:${op}:${relativePath}`); },
      beforePublish({ index, op }) { events.push(`publish:${index}:${op}`); },
      afterCommit({ index, op }) { events.push(`after:${index}:${op}`); },
    } });

    const result = await execute(tool, {
      changes: [
        { relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), find: "world", replace: "nexora" },
        { op: "create", relativePath: "new.txt", content: "new\n" },
        { op: "delete", relativePath: "b.txt", expectedSha256: digest("goodbye\nworld\n") },
        { op: "move", relativePath: "c.txt", expectedSha256: digest("moved\n"), destinationPath: "dest/c.txt" },
      ],
    }, { signal: new AbortController().signal });

    expect(result).toMatchObject({
      status: "committed",
      files: [
        { op: "update", relativePath: "src/a.txt", outcome: "committed" },
        { op: "create", relativePath: "src/new.txt", outcome: "committed" },
        { op: "delete", relativePath: "src/b.txt", outcome: "committed" },
        { op: "move", relativePath: "src/c.txt", destinationPath: "src/dest/c.txt", outcome: "committed" },
      ],
    });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nnexora\n");
    expect(readFileSync(path.join(root, "src", "new.txt"), "utf8")).toBe("new\n");
    expect(existsSync(path.join(root, "src", "b.txt"))).toBe(false);
    expect(existsSync(path.join(root, "src", "c.txt"))).toBe(false);
    expect(readFileSync(path.join(root, "src", "dest", "c.txt"), "utf8")).toBe("moved\n");
    expect(events.filter((event) => event.startsWith("commit:"))).toEqual([
      "commit:0:update:src/a.txt", "commit:1:create:src/new.txt", "commit:2:delete:src/b.txt", "commit:3:move:src/c.txt",
    ]);
    expect(events.filter((event) => event.startsWith("publish:"))).toHaveLength(4);
    expect(events.filter((event) => event.startsWith("after:"))).toHaveLength(4);
    expect(events.slice(0, 2)).toEqual(["sync:preflight:src", "sync:preflight:src/dest"]);
    expect(events.indexOf("commit:0:update:src/a.txt")).toBeLessThan(events.indexOf("publish:0:update"));
    expect(events.indexOf("publish:0:update")).toBeLessThan(events.indexOf("after:0:update"));
  });

  it("rolls back committed update/create/delete/move changes when a later change fails", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "c.txt"), "moved\n");
    writeFileSync(path.join(root, "src", "d.txt"), "delta\n");
    mkdirSync(path.join(root, "src", "dest"));
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src", hooks: {
      beforeCommit({ index }) { if (index === 4) throw new Error("later failure"); },
    } });

    const result = await execute(tool, {
      changes: [
        { relativePath: "a.txt", expectedSha256: digest("hello\nworld\n"), find: "world", replace: "nexora" },
        { op: "create", relativePath: "new.txt", content: "new\n" },
        { op: "delete", relativePath: "b.txt", expectedSha256: digest("goodbye\nworld\n") },
        { op: "move", relativePath: "c.txt", expectedSha256: digest("moved\n"), destinationPath: "dest/c.txt" },
        { relativePath: "d.txt", expectedSha256: digest("delta\n"), find: "delta", replace: "changed" },
      ],
    }, { signal: new AbortController().signal });

    expect(result).toMatchObject({
      status: "partially_applied",
      files: [
        { op: "update", outcome: "rolled_back_with_metadata_limits" },
        { op: "create", outcome: "rolled_back_with_metadata_limits" },
        { op: "delete", outcome: "rolled_back_with_metadata_limits" },
        { op: "move", outcome: "rolled_back_with_metadata_limits" },
        { op: "update", outcome: "failed" },
      ],
    });
    expect(readFileSync(path.join(root, "src", "a.txt"), "utf8")).toBe("hello\nworld\n");
    expect(existsSync(path.join(root, "src", "new.txt"))).toBe(false);
    expect(readFileSync(path.join(root, "src", "b.txt"), "utf8")).toBe("goodbye\nworld\n");
    expect(readFileSync(path.join(root, "src", "c.txt"), "utf8")).toBe("moved\n");
    expect(existsSync(path.join(root, "src", "dest", "c.txt"))).toBe(false);
    expect(readFileSync(path.join(root, "src", "d.txt"), "utf8")).toBe("delta\n");
  }, 20_000);

  it("binds and revalidates create, delete and move preconditions", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "c.txt"), "c\n");
    mkdirSync(path.join(root, "src", "dest"));
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const signal = new AbortController().signal;

    const createBinding = await tool.prepareIntentBinding!({ changes: [{ op: "create", relativePath: "new.txt", content: "secret body\n" }] }, { signal });
    expect(createBinding.preconditions).toMatchObject({
      files: [{ kind: "workspace_patch_create", op: "create", relativePath: "src/new.txt", targetExists: false, parent: { realPath: expect.any(String), inode: expect.any(String) } }],
    });
    expect(JSON.stringify(createBinding.preconditions)).not.toContain("secret body");
    writeFileSync(path.join(root, "src", "new.txt"), "surprise\n");
    expect(() => createBinding.revalidate(signal)).toThrow("already exists");

    const deleteBinding = await tool.prepareIntentBinding!({ changes: [{ op: "delete", relativePath: "b.txt", expectedSha256: digest("goodbye\nworld\n") }] }, { signal });
    expect(deleteBinding.preconditions).toMatchObject({
      files: [{ kind: "workspace_patch_preimage", op: "delete", relativePath: "src/b.txt", sha256: digest("goodbye\nworld\n") }],
    });
    writeFileSync(path.join(root, "src", "b.txt"), "changed\n");
    expect(() => deleteBinding.revalidate(signal)).toThrow("preimage changed");

    const moveBinding = await tool.prepareIntentBinding!({ changes: [{ op: "move", relativePath: "c.txt", expectedSha256: digest("c\n"), destinationPath: "dest/c.txt" }] }, { signal });
    expect(moveBinding.preconditions).toMatchObject({
      files: [{ kind: "workspace_patch_preimage", op: "move", relativePath: "src/c.txt", destination: { relativePath: "src/dest/c.txt", targetExists: false, parent: { realPath: expect.any(String), inode: expect.any(String) } } }],
    });
    writeFileSync(path.join(root, "src", "dest", "c.txt"), "occupant\n");
    expect(() => moveBinding.revalidate(signal)).toThrow("already exists");
  });

  it("rejects repeated execution of create, delete and move patches", async () => {
    const root = workspace();
    writeFileSync(path.join(root, "src", "c.txt"), "c\n");
    mkdirSync(path.join(root, "src", "dest"));
    const tool = createNodeApplyPatchTool({ workspaceRoot: root, cwd: "src" });
    const signal = new AbortController().signal;

    const createInput = { changes: [{ op: "create" as const, relativePath: "new.txt", content: "new\n" }] };
    await execute(tool, createInput, { signal });
    await expect(execute(tool, createInput, { signal })).resolves.toMatchObject({ status: "failed_before_commit", error: { code: "target_exists" } });

    const moveInput = { changes: [{ op: "move" as const, relativePath: "c.txt", expectedSha256: digest("c\n"), destinationPath: "dest/c.txt" }] };
    await execute(tool, moveInput, { signal });
    await expect(execute(tool, moveInput, { signal })).resolves.toMatchObject({ status: "failed_before_commit", error: { code: "not_found" } });

    const deleteInput = { changes: [{ op: "delete" as const, relativePath: "b.txt", expectedSha256: digest("goodbye\nworld\n") }] };
    await execute(tool, deleteInput, { signal });
    await expect(execute(tool, deleteInput, { signal })).resolves.toMatchObject({ status: "failed_before_commit", error: { code: "not_found" } });
  });

  it("validates operation-specific change fields", () => {
    const root = workspace();
    const tool = createNodeApplyPatchTool({ workspaceRoot: root });
    expect(() => tool.input.parse({ changes: [{ op: "bogus", relativePath: "a.txt" }] })).toThrow("op");
    expect(() => tool.input.parse({ changes: [{ op: "create", relativePath: "a.txt", content: "x", find: "y" }] })).toThrow("unknown");
    expect(() => tool.input.parse({ changes: [{ op: "create", relativePath: "a.txt" }] })).toThrow("content");
    expect(() => tool.input.parse({ changes: [{ op: "delete", relativePath: "a.txt" }] })).toThrow("expectedSha256");
    expect(() => tool.input.parse({ changes: [{ op: "move", relativePath: "a.txt", expectedSha256: digest("x") }] })).toThrow("destinationPath");
    expect(() => tool.input.parse({ changes: [{ op: "update", relativePath: "a.txt", expectedSha256: digest("x"), find: "a", replace: "b", content: "x" }] })).toThrow("unknown");
  });
});
