import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DirectoryThreadLockManager, inspectThreadLockOwner } from "../../../src/adapters/persistence/directory-thread-lock.js";
import { threadId } from "../../../src/domain/model.js";
import { ThreadLockHeldError, ThreadOwnershipLostError } from "../../../src/ports/thread-lock.js";

import { testStateDirectoryHooks } from "./test-state-directory-hooks.js";

const THREAD_ID = threadId("thread-lock-test");

function tempThreadDirectory(): string {
  return mkdtempSync(path.join(tmpdir(), "nexora-lock-"));
}

describe("DirectoryThreadLockManager", () => {
  it("allows exactly one owner at a time and increments generation after release", () => {
    const directory = tempThreadDirectory();
    const manager = new DirectoryThreadLockManager(testStateDirectoryHooks);
    const first = manager.acquire({ threadId: THREAD_ID, threadDirectory: directory, ownerLabel: "first" });

    expect(first.owner.generation).toBe(1);
    expect(() =>
      manager.acquire({ threadId: THREAD_ID, threadDirectory: directory, ownerLabel: "second" }),
    ).toThrow(ThreadLockHeldError);

    first.release();
    const second = manager.acquire({ threadId: THREAD_ID, threadDirectory: directory, ownerLabel: "second" });
    expect(second.owner.generation).toBe(2);
    second.release();
  });

  it("fails ownership checks when owner metadata is missing or generation changes", () => {
    const directory = tempThreadDirectory();
    const handle = new DirectoryThreadLockManager(testStateDirectoryHooks).acquire({
      threadId: THREAD_ID,
      threadDirectory: directory,
      ownerLabel: "owner",
    });

    writeFileSync(path.join(directory, ".nexora-fencing-generation.json"), JSON.stringify({ schemaVersion: 1, generation: 99 }));
    expect(() => handle.assertOwned()).toThrow(ThreadOwnershipLostError);
  });

  it("rejects symlink thread and metadata paths", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "nexora-lock-parent-"));
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-lock-outside-"));
    const threadDirectory = path.join(parent, "thread");
    symlinkSync(outside, threadDirectory, "dir");

    expect(() =>
      new DirectoryThreadLockManager(testStateDirectoryHooks).acquire({ threadId: THREAD_ID, threadDirectory, ownerLabel: "owner" }),
    ).toThrow(ThreadOwnershipLostError);

    rmSync(threadDirectory);
    mkdirSync(threadDirectory, { mode: 0o700 });
    const generationTarget = path.join(parent, "generation-target.json");
    writeFileSync(generationTarget, JSON.stringify({ schemaVersion: 1, generation: 1 }));
    symlinkSync(generationTarget, path.join(threadDirectory, ".nexora-fencing-generation.json"));
    expect(() =>
      new DirectoryThreadLockManager(testStateDirectoryHooks).acquire({ threadId: THREAD_ID, threadDirectory, ownerLabel: "owner" }),
    ).toThrow(ThreadOwnershipLostError);
  });

  it("rejects owner and generation symlinks during ownership checks", () => {
    const directory = tempThreadDirectory();
    const handle = new DirectoryThreadLockManager(testStateDirectoryHooks).acquire({
      threadId: THREAD_ID,
      threadDirectory: directory,
      ownerLabel: "owner",
    });
    const ownerPath = path.join(directory, ".nexora-lock", "owner.json");
    const ownerCopy = path.join(directory, "owner-copy.json");
    writeFileSync(ownerCopy, readFileSync(ownerPath));
    rmSync(ownerPath);
    symlinkSync(ownerCopy, ownerPath);
    expect(() => handle.assertOwned()).toThrow(ThreadOwnershipLostError);

    rmSync(ownerPath);
    writeFileSync(ownerPath, readFileSync(ownerCopy));
    const generationPath = path.join(directory, ".nexora-fencing-generation.json");
    const generationCopy = path.join(directory, "generation-copy.json");
    writeFileSync(generationCopy, readFileSync(generationPath));
    rmSync(generationPath);
    symlinkSync(generationCopy, generationPath);
    expect(() => handle.assertOwned()).toThrow(ThreadOwnershipLostError);
  });

  it("rejects repair and release through symlink lock directories", () => {
    const directory = tempThreadDirectory();
    const handle = new DirectoryThreadLockManager(testStateDirectoryHooks).acquire({
      threadId: THREAD_ID,
      threadDirectory: directory,
      ownerLabel: "owner",
    });
    const lockDirectory = path.join(directory, ".nexora-lock");
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-lock-outside-"));
    rmSync(lockDirectory, { recursive: true });
    symlinkSync(outside, lockDirectory, "dir");

    expect(() => handle.release()).toThrow(ThreadOwnershipLostError);
    expect(() =>
      new DirectoryThreadLockManager(testStateDirectoryHooks).repairAfterConfirmedStop?.({
        threadDirectory: directory,
        evidence: {
          kind: "incomplete-acquisition",
          confirmedNoWriterProcesses: true,
          operatorReason: "repair",
        },
      }),
    ).toThrow(ThreadOwnershipLostError);
  });

  it("rejects repair while the recorded owner process may still be alive", () => {
    const directory = tempThreadDirectory();
    new DirectoryThreadLockManager(testStateDirectoryHooks).acquire({ threadId: THREAD_ID, threadDirectory: directory, ownerLabel: "owner" });

    expect(() =>
      new DirectoryThreadLockManager(testStateDirectoryHooks).repairAfterConfirmedStop?.({
        threadDirectory: directory,
        evidence: { kind: "recorded-owner-stopped", confirmedStoppedPid: process.pid },
      }),
    ).toThrow(ThreadLockHeldError);
  });

  it("does not treat missing owner metadata as reliable stopped-process evidence", () => {
    const directory = tempThreadDirectory();
    const lockDirectory = path.join(directory, ".nexora-lock");
    mkdirSync(lockDirectory, { mode: 0o700 });

    expect(() => new DirectoryThreadLockManager(testStateDirectoryHooks).repairAfterConfirmedStop({
      threadDirectory: directory,
      evidence: { kind: "incomplete-acquisition", confirmedNoWriterProcesses: true, operatorReason: "test repair" },
    })).toThrow(ThreadOwnershipLostError);
    expect(existsSync(lockDirectory)).toBe(true);
    expect(existsSync(path.join(directory, ".nexora-lock-repair-evidence"))).toBe(false);
  });

  it("cannot bypass a valid live owner using incomplete-acquisition evidence", () => {
    const directory = tempThreadDirectory();
    const manager = new DirectoryThreadLockManager(testStateDirectoryHooks);
    const handle = manager.acquire({ threadId: THREAD_ID, threadDirectory: directory, ownerLabel: "owner" });
    expect(() => manager.repairAfterConfirmedStop({
      threadDirectory: directory,
      evidence: { kind: "incomplete-acquisition", confirmedNoWriterProcesses: true, operatorReason: "repair" },
    })).toThrow(ThreadOwnershipLostError);
    expect(() => handle.assertOwned()).not.toThrow();
    handle.release();
  });

  it("rejects incomplete acquisition repair without a reason", () => {
    const directory = tempThreadDirectory();
    mkdirSync(path.join(directory, ".nexora-lock"), { mode: 0o700 });

    expect(() =>
      new DirectoryThreadLockManager(testStateDirectoryHooks).repairAfterConfirmedStop?.({
        threadDirectory: directory,
        evidence: {
          kind: "incomplete-acquisition",
          confirmedNoWriterProcesses: true,
          operatorReason: " ",
        },
      }),
    ).toThrow(ThreadOwnershipLostError);
  });

  it("inspects the owner record of a held lock without mutating it", () => {
    const directory = tempThreadDirectory();
    expect(inspectThreadLockOwner(directory)).toBeNull();

    const handle = new DirectoryThreadLockManager(testStateDirectoryHooks).acquire({
      threadId: THREAD_ID,
      threadDirectory: directory,
      ownerLabel: "inspector",
    });
    const inspection = inspectThreadLockOwner(directory);
    expect(inspection).toMatchObject({ pid: process.pid, ownerLabel: "inspector" });
    expect(typeof inspection!.acquiredAt).toBe("string");
    handle.release();
    expect(inspectThreadLockOwner(directory)).toBeNull();
  });

  it("repairs a residual lock whose recorded owner process is dead", async () => {
    const directory = tempThreadDirectory();
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.pid).toBeTypeOf("number");
    const deadPid = dead.pid!;
    const lockDirectory = path.join(directory, ".nexora-lock");
    mkdirSync(lockDirectory, { mode: 0o700 });
    writeFileSync(path.join(lockDirectory, "owner.json"), JSON.stringify({
      schemaVersion: 1,
      threadId: THREAD_ID,
      ownerToken: "dead-owner-token",
      ownerLabel: "dead",
      generation: 1,
      pid: deadPid,
      acquiredAt: new Date().toISOString(),
    }), { mode: 0o600 });

    const result = await new DirectoryThreadLockManager(testStateDirectoryHooks).repairAfterConfirmedStop({
      threadDirectory: directory,
      evidence: { kind: "recorded-owner-stopped", confirmedStoppedPid: deadPid },
    });

    expect(existsSync(lockDirectory)).toBe(false);
    expect(result.archivedLockPath).toContain(".nexora-lock-repair-evidence");
    expect(existsSync(result.archivedLockPath)).toBe(true);
  });
});
