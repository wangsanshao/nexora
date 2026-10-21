import { existsSync, linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  WorkspacePathResolutionError,
  WorkspacePathResolver,
} from "../../../src/adapters/tools/workspace-path-resolver.js";

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-workspace-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.txt"), "hello");
  return root;
}

describe("WorkspacePathResolver", () => {
  it("resolves cwd-relative regular files", () => {
    const root = workspace();
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, cwd: "src", maxFileBytes: 1024 });

    expect(resolver.resolve("a.txt")).toMatchObject({
      inputPath: "a.txt",
      relativePath: "src/a.txt",
      sizeBytes: 5,
      nlink: 1,
    });
  });

  it("rejects absolute and escaping paths", () => {
    const root = workspace();
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, cwd: "src", maxFileBytes: 1024 });

    expect(() => resolver.resolve(path.join(root, "src", "a.txt"))).toThrow(WorkspacePathResolutionError);
    expect(() => resolver.resolve("../../outside.txt")).toThrow("path escapes");
  });

  it("rejects symlink components", () => {
    const root = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-outside-"));
    writeFileSync(path.join(outside, "secret.txt"), "secret");
    symlinkSync(outside, path.join(root, "src", "link"), "dir");
    symlinkSync(path.join(root, "src", "a.txt"), path.join(root, "src", "file-link.txt"));
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, cwd: "src", maxFileBytes: 1024 });

    expect(() => resolver.resolve("link/secret.txt")).toThrow("symlinks are not allowed");
    expect(() => resolver.resolve("file-link.txt")).toThrow("symlinks are not allowed");
  });

  it("rejects hard links, directories, missing files, and large files", () => {
    const root = workspace();
    linkSync(path.join(root, "src", "a.txt"), path.join(root, "src", "hard.txt"));
    writeFileSync(path.join(root, "src", "large.txt"), "123456");
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, cwd: "src", maxFileBytes: 5 });

    expect(() => resolver.resolve("hard.txt")).toThrow("hard-linked");
    expect(() => resolver.resolve(".")).toThrow("regular file");
    expect(() => resolver.resolve("missing.txt")).toThrow("path does not exist");
    expect(() => resolver.resolve("large.txt")).toThrow("byte limit");
  });

  it("lists directories with stable limits", () => {
    const root = workspace();
    mkdirSync(path.join(root, "src", "nested"));
    writeFileSync(path.join(root, "src", "nested", "b.txt"), "world");
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, cwd: "src", maxFileBytes: 1024 });

    expect(resolver.resolveDirectory(".")).toMatchObject({ relativePath: "src" });
    expect(resolver.listDirectory(".", { maxDepth: 2, maxEntries: 10, maxScanBytes: 1024 }).map((entry) => entry.path)).toEqual([
      "src/a.txt",
      "src/nested",
      "src/nested/b.txt",
    ]);
    expect(() => resolver.listDirectory(".", { maxDepth: 2, maxEntries: 1, maxScanBytes: 1024 })).toThrow("entry limit");
    expect(() => resolver.listDirectory(".", { maxDepth: 2, maxEntries: 10, maxScanBytes: 1 })).toThrow("scan byte limit");
  });

  it("honors aborted signals", () => {
    const root = workspace();
    const controller = new AbortController();
    controller.abort();
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 1024 });

    expect(() => resolver.resolve("src/a.txt", controller.signal)).toThrow();
    expect(existsSync(path.join(root, "src", "a.txt"))).toBe(true);
  });
});
