import { lstatSync } from "node:fs";
import type { DurabilitySyncHooks } from "../../../src/adapters/persistence/durability-sync.js";
import type { StateDirectoryPlatformHooks } from "../../../src/adapters/persistence/state-directory.js";

// Test doubles only: these hooks are not proof of real Windows ACL or fsync safety.
export const testDurabilityHooks: DurabilitySyncHooks = process.platform === "win32" ? {
  syncDirectory() {},
  syncFile() {},
} : {};

export const testStateDirectoryHooks: StateDirectoryPlatformHooks = process.platform === "win32" ? {
  ensureWindowsAcl(target) {
    const entry = lstatSync(target);
    if (entry.isSymbolicLink() || !entry.isDirectory() && !entry.isFile()) {
      throw new Error("Fake Windows ACL verifier rejects an unsafe fixture");
    }
  },
  syncDirectory() {},
} : {};
