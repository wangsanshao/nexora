import { lstatSync, renameSync } from "node:fs";
import type { DurabilitySyncHooks } from "../../../src/adapters/persistence/durability-sync.js";
import type { StateDirectoryPlatformHooks } from "../../../src/adapters/persistence/state-directory.js";

// Test doubles only: these hooks are not proof of real Windows ACL or fsync safety.
// On Windows they must cover every durability primitive, otherwise `renameStrict`
// falls through to the C# helper (windows-durability.ts) and spawns a child process,
// which the no-exec test forbids. `platform: "win32"` also keeps the bridge out of
// the fallback branch for the other primitives.
export const testDurabilityHooks: DurabilitySyncHooks = process.platform === "win32" ? {
  syncDirectory() {},
  syncFile() {},
  rename(from, to) {
    renameSync(from, to);
  },
  platform: "win32",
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
