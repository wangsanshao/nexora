import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertNonSymlinkDirectory,
  assertRegularFileIfExists,
  assertStateDirectory,
  ensureStateDirectory,
  ensureThreadDirectory,
} from "../../../src/adapters/persistence/state-directory.js";
import { syncDirectoryIfSupported } from "../../../src/adapters/persistence/durability-sync.js";
import { testStateDirectoryHooks } from "./test-state-directory-hooks.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, fsyncSync: vi.fn(original.fsyncSync) };
});

const roots: string[] = [];
function root(): string {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "nexora-private-state-"));
  roots.push(directory);
  return directory;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(fs.fsyncSync).mockReset();
  for (const directory of roots.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("private state directory boundaries", () => {
  it("fails closed before creation without a Windows private ACL verifier", () => {
    const state = path.join(root(), "missing");
    expect(() => ensureStateDirectory(state, { platform: "win32" })).toThrow("verified private ACL hook");
    expect(fs.existsSync(state)).toBe(false);
  });

  it("propagates failed Windows ACL verification for directories and files", () => {
    const state = root();
    const hooks = { platform: "win32" as const, ensureWindowsAcl: () => { throw new Error("ACL not private"); } };
    expect(() => assertStateDirectory(state, hooks)).toThrow("ACL not private");
    const file = path.join(state, "secret");
    fs.writeFileSync(file, "private", { mode: 0o600 });
    expect(() => assertRegularFileIfExists(file, "Secret", hooks)).toThrow("ACL not private");
  });

  it("explicit fake verifier covers every controlled layer, not just the root", () => {
    const state = root();
    const verified: string[] = [];
    // Test-only verification hook; this does not prove a real Windows ACL is safe.
    const fakeAclVerifier = (target: string): void => { verified.push(target); };
    const directory = ensureThreadDirectory(state, "thread-1", { platform: "win32", ensureWindowsAcl: fakeAclVerifier, syncDirectory() {} });
    expect(verified).toContain(state);
    expect(verified).toContain(path.join(state, "threads"));
    expect(verified).toContain(directory);
  });

  it("syncs the parent after each newly created controlled directory", () => {
    const parent = root();
    const synced: string[] = [];
    const state = path.join(parent, "a", "state");
    const hooks = { ...testStateDirectoryHooks, syncDirectory: (directory: string) => { synced.push(directory); } };
    const thread = ensureThreadDirectory(ensureStateDirectory(state, hooks).path, "thread-1", hooks);
    expect(synced).toEqual([parent, path.join(parent, "a"), state, path.join(state, "threads")]);
    if (process.platform !== "win32") expect(fs.statSync(thread).mode & 0o077).toBe(0);
  });

  it("rejects user-controlled ancestor symlinks before creating state", () => {
    const parent = root();
    const outside = root();
    const alias = path.join(parent, "alias");
    fs.symlinkSync(outside, alias, "dir");
    expect(() => ensureStateDirectory(path.join(alias, "state"), testStateDirectoryHooks)).toThrow("ancestors must not contain symlinks");
    expect(fs.existsSync(path.join(outside, "state"))).toBe(false);
  });

  it.runIf(process.platform === "darwin")("accepts the macOS system /var temporary directory alias", () => {
    const state = root();
    expect(() => assertStateDirectory(state)).not.toThrow();
    expect(fs.realpathSync("/var")).toBe("/private/var");
  });

  it.runIf(process.platform !== "win32")("rechecks private permissions for existing sensitive layers and files", () => {
    const state = root();
    const thread = ensureThreadDirectory(state, "thread-1");
    fs.chmodSync(thread, 0o755);
    expect(() => ensureThreadDirectory(state, "thread-1")).toThrow("private to the current user");
    fs.chmodSync(thread, 0o700);
    const secret = path.join(thread, "secret");
    fs.writeFileSync(secret, "secret", { mode: 0o644 });
    expect(() => assertRegularFileIfExists(secret, "Secret")).toThrow("private to the current user");
    fs.chmodSync(secret, 0o600);
    const linked = path.join(thread, "linked");
    fs.linkSync(secret, linked);
    expect(() => assertRegularFileIfExists(secret, "Secret")).toThrow("one link");
  });

  it.runIf(process.platform !== "win32")("rejects private-looking paths owned by a different uid", () => {
    const state = root();
    const currentUid = process.getuid!();
    vi.spyOn(process, "getuid").mockReturnValue(currentUid + 1);
    expect(() => assertNonSymlinkDirectory(state, "State")).toThrow("owned by and private");
  });
});

describe("directory synchronization capability", () => {
  it("only downgrades an explicit unsupported directory fsync", () => {
    const state = root();
    const hooks = {
      syncDirectory() {
        throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
      },
    };
    expect(syncDirectoryIfSupported(state, hooks)).toBe(false);
  });

  it.runIf(process.platform !== "win32").each(["EIO", "ENOSPC"])("propagates real %s directory fsync errors", (code) => {
    const state = root();
    vi.mocked(fs.fsyncSync).mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    expect(() => syncDirectoryIfSupported(state)).toThrow(code);
  });

  it.runIf(process.platform !== "win32").each(["EACCES", "EPERM"])("propagates real %s directory fsync errors on POSIX", (code) => {
    const state = root();
    vi.mocked(fs.fsyncSync).mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    expect(() => syncDirectoryIfSupported(state)).toThrow(code);
  });

  it.runIf(process.platform === "win32")("downgrades Windows EPERM directory fsync to unsupported", () => {
    const state = root();
    const hooks = {
      syncDirectory() {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    };
    expect(syncDirectoryIfSupported(state, hooks)).toBe(false);
  });

  it.runIf(process.platform !== "win32")("propagates missing-directory open errors", () => {
    expect(() => syncDirectoryIfSupported(path.join(root(), "missing"))).toThrow();
  });
});
