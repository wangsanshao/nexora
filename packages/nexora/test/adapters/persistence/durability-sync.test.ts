import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  supportsDirectorySync,
  syncDirectoryIfSupported,
  syncDirectoryStrict,
  syncFileStrict,
} from "../../../src/adapters/persistence/durability-sync.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-durability-sync-"));
  roots.push(root);
  return root;
}

describe("durability sync platform behaviour", () => {
  it("reports directory sync support per platform", () => {
    expect(supportsDirectorySync("win32")).toBe(false);
    expect(supportsDirectorySync("darwin")).toBe(true);
    expect(supportsDirectorySync("linux")).toBe(true);
  });

  it("treats strict directory sync as a no-op on Windows", () => {
    const directory = tempDir();
    expect(() => syncDirectoryStrict(directory, { platform: "win32" })).not.toThrow();
  });

  it("reports unsupported directory sync on Windows", () => {
    const directory = tempDir();
    expect(syncDirectoryIfSupported(directory, { platform: "win32" })).toBe(false);
  });

  it.runIf(process.platform !== "win32")("still flushes directories on POSIX", () => {
    const directory = tempDir();
    expect(syncDirectoryIfSupported(directory)).toBe(true);
  });

  it("keeps file flushes independent of directory support", () => {
    const directory = tempDir();
    const filePath = path.join(directory, "journal.jsonl");
    writeFileSync(filePath, "{}\n");
    expect(() => syncFileStrict(filePath, { platform: "win32" })).not.toThrow();
  });
});
