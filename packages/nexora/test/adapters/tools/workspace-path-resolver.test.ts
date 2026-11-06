import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

const readProbe = vi.hoisted(() => ({ action: undefined as (() => void) | undefined, bytes: 0, calls: 0, directoryReads: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    opendirSync(...args: Parameters<typeof fs.opendirSync>) {
      const directory = fs.opendirSync(...args);
      const read = directory.readSync.bind(directory);
      directory.readSync = () => { readProbe.directoryReads++; return read(); };
      return directory;
    },
    readSync(fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) {
      const action = readProbe.action;
      readProbe.action = undefined;
      action?.();
      const count = fs.readSync(fd, buffer, offset, length, position);
      readProbe.bytes += count;
      readProbe.calls++;
      return count;
    },
  };
});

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

  it("lists directories with stable limits", async () => {
    const root = workspace();
    mkdirSync(path.join(root, "src", "nested"));
    writeFileSync(path.join(root, "src", "nested", "b.txt"), "world");
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, cwd: "src", maxFileBytes: 1024 });

    expect(resolver.resolveDirectory(".")).toMatchObject({ relativePath: "src" });
    expect((await resolver.listDirectory(".", { maxDepth: 2, maxEntries: 10, maxScanBytes: 1024 * 1024 })).entries.map((entry) => entry.path)).toEqual([
      "src/a.txt",
      "src/nested",
      "src/nested/b.txt",
    ]);
    await expect(resolver.listDirectory(".", { maxDepth: 2, maxEntries: 1, maxScanBytes: 1024 * 1024 })).rejects.toThrow("entry limit");
    await expect(resolver.listDirectory(".", { maxDepth: 2, maxEntries: 10, maxScanBytes: 1 })).rejects.toThrow("scan byte limit");
  });

  it("skips symlink entries instead of failing the whole listing", async () => {
    const root = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-outside-"));
    writeFileSync(path.join(outside, "secret.txt"), "hidden");
    symlinkSync(outside, path.join(root, "src", "linked-dir"), "dir");
    symlinkSync(path.join(root, "src", "a.txt"), path.join(root, "src", "linked-file.txt"));
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, cwd: "src", maxFileBytes: 1024 });

    expect((await resolver.listDirectory(".", { maxDepth: 2, maxEntries: 10, maxScanBytes: 1024 * 1024 })).entries.map((entry) => entry.path))
      .toEqual(["src/a.txt"]);
  });

  it("rejects same-size new file identities and changed mode", () => {
    const root = workspace();
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 1024 });
    const before = resolver.snapshotResolvedFile("src/a.txt");
    writeFileSync(path.join(root, "replacement"), "hello");
    renameSync(path.join(root, "replacement"), path.join(root, "src", "a.txt"));
    expect(() => resolver.revalidateResolvedFile(before)).toThrow("identity changed");
    // Windows chmod only toggles the read-only attribute, so POSIX mode is not observable there.
    if (process.platform !== "win32") {
      const after = resolver.snapshotResolvedFile("src/a.txt");
      chmodSync(path.join(root, "src", "a.txt"), 0o600);
      expect(() => resolver.revalidateResolvedFile(after)).toThrow("metadata changed");
    }
  });

  it("allows names beginning with two dots but rejects actual traversal", () => {
    const root = workspace();
    writeFileSync(path.join(root, "..safe"), "hello");
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 1024 });
    expect(resolver.resolve("..safe").relativePath).toBe("..safe");
    expect(() => resolver.resolve("../escape")).toThrow("escapes");
  });

  it("yields during bounded enumeration so cancellation stops the scan", async () => {
    const root = workspace();
    // Two batches of the 32-entry yield interval; Windows runners write far slower.
    for (let index = 0; index < 64; index++) writeFileSync(path.join(root, "src", `entry-${index}`), "x");
    const controller = new AbortController();
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 1024 });
    const scan = resolver.listDirectory("src", { maxDepth: 1, maxEntries: 512, maxScanBytes: 64 * 1024 }, controller.signal);
    setImmediate(() => controller.abort(new Error("scan cancelled")));
    await expect(scan).rejects.toThrow("scan cancelled");
  }, 20_000);

  it("enforces the byte cap again when a file grows after resolution", () => {
    const root = workspace();
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 5 });
    const snapshot = resolver.snapshotResolvedFile("src/a.txt");
    writeFileSync(path.join(root, "src", "a.txt"), "123456");
    expect(() => resolver.readResolvedFile(snapshot)).toThrow("byte limit");
  });

  it("stops enumeration at the entry cap without reading the entire directory", async () => {
    const root = workspace();
    for (let index = 0; index < 20; index++) writeFileSync(path.join(root, "src", `entry-${index}`), "x");
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 1024 });
    readProbe.directoryReads = 0;
    await expect(resolver.listDirectory("src", { maxDepth: 1, maxEntries: 1, maxScanBytes: 1024 })).rejects.toThrow("entry limit");
    expect(readProbe.directoryReads).toBe(2);
  });

  it("stops at the cap and reports truncation when asked to", async () => {
    const root = workspace();
    for (let index = 0; index < 20; index++) writeFileSync(path.join(root, "src", `entry-${index}`), "x");
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 1024 });
    const listing = await resolver.listDirectory("src", { maxDepth: 1, maxEntries: 4, maxScanBytes: 1024, onLimit: "truncate" });
    expect(listing.truncated).toBe(true);
    expect(listing.entries).toHaveLength(4);
  });

  it("reads at most cap+1 bytes even if the opened inode grows after fstat", () => {
    const root = workspace();
    const resolver = new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 5 });
    const snapshot = resolver.snapshotResolvedFile("src/a.txt");
    readProbe.bytes = 0;
    readProbe.calls = 0;
    readProbe.action = () => writeFileSync(path.join(root, "src", "a.txt"), "x".repeat(1024 * 1024));
    expect(() => resolver.readResolvedFile(snapshot)).toThrow("byte limit");
    expect(readProbe.bytes).toBe(6);
    expect(readProbe.calls).toBe(1);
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
