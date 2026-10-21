import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { DirectoryThreadLockManager } from "../../../src/adapters/persistence/directory-thread-lock.js";
import { threadId } from "../../../src/domain/model.js";
import { ThreadLockHeldError, ThreadOwnershipLostError } from "../../../src/ports/thread-lock.js";

const THREAD_ID = threadId("thread-lock-test");

function tempThreadDirectory(): string {
  return mkdtempSync(path.join(tmpdir(), "nexora-lock-"));
}

describe("DirectoryThreadLockManager", () => {
  it("allows exactly one owner at a time and increments generation after release", () => {
    const directory = tempThreadDirectory();
    const manager = new DirectoryThreadLockManager();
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
    const handle = new DirectoryThreadLockManager().acquire({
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
      new DirectoryThreadLockManager().acquire({ threadId: THREAD_ID, threadDirectory, ownerLabel: "owner" }),
    ).toThrow(ThreadOwnershipLostError);

    rmSync(threadDirectory);
    mkdirSync(threadDirectory, { mode: 0o700 });
    const generationTarget = path.join(parent, "generation-target.json");
    writeFileSync(generationTarget, JSON.stringify({ schemaVersion: 1, generation: 1 }));
    symlinkSync(generationTarget, path.join(threadDirectory, ".nexora-fencing-generation.json"));
    expect(() =>
      new DirectoryThreadLockManager().acquire({ threadId: THREAD_ID, threadDirectory, ownerLabel: "owner" }),
    ).toThrow(ThreadOwnershipLostError);
  });

  it("rejects owner and generation symlinks during ownership checks", () => {
    const directory = tempThreadDirectory();
    const handle = new DirectoryThreadLockManager().acquire({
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
    const handle = new DirectoryThreadLockManager().acquire({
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
      new DirectoryThreadLockManager().repairAfterConfirmedStop?.({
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
    new DirectoryThreadLockManager().acquire({ threadId: THREAD_ID, threadDirectory: directory, ownerLabel: "owner" });

    expect(() =>
      new DirectoryThreadLockManager().repairAfterConfirmedStop?.({
        threadDirectory: directory,
        evidence: { kind: "recorded-owner-stopped", confirmedStoppedPid: process.pid },
      }),
    ).toThrow(ThreadLockHeldError);
  });

  it("archives lock repair evidence for incomplete acquisition", () => {
    const directory = tempThreadDirectory();
    mkdirSync(path.join(directory, ".nexora-lock"), { mode: 0o700 });

    const result = new DirectoryThreadLockManager().repairAfterConfirmedStop?.({
      threadDirectory: directory,
      evidence: {
        kind: "incomplete-acquisition",
        confirmedNoWriterProcesses: true,
        operatorReason: "test repair",
      },
    });

    expect(result?.archivedLockPath).toEqual(expect.stringContaining(".nexora-lock-repair-evidence"));
    expect(existsSync(path.join(directory, ".nexora-lock"))).toBe(false);
    expect(readFileSync(path.join(result!.archivedLockPath, "repair-evidence.json"), "utf8")).toContain(
      "test repair",
    );
  });

  it("rejects incomplete acquisition repair without a reason", () => {
    const directory = tempThreadDirectory();
    mkdirSync(path.join(directory, ".nexora-lock"), { mode: 0o700 });

    expect(() =>
      new DirectoryThreadLockManager().repairAfterConfirmedStop?.({
        threadDirectory: directory,
        evidence: {
          kind: "incomplete-acquisition",
          confirmedNoWriterProcesses: true,
          operatorReason: " ",
        },
      }),
    ).toThrow(ThreadOwnershipLostError);
  });
});
