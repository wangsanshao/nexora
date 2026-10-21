import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FilesystemArtifactStore } from "../../../src/adapters/persistence/filesystem-artifact-store.js";
import { threadArtifactPath } from "../../../src/adapters/persistence/state-directory.js";
import { threadId } from "../../../src/domain/model.js";
import {
  ArtifactStoreLimitError,
  ArtifactStoreTerminalFailureError,
  type ArtifactHash,
  type ArtifactReference,
} from "../../../src/ports/artifact-store.js";

const THREAD_ID = threadId("thread-1");
let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-artifacts-"));
  tempRoots.push(root);
  return root;
}

function store(
  root = tempRoot(),
  options: Partial<ConstructorParameters<typeof FilesystemArtifactStore>[0]> = {},
): FilesystemArtifactStore {
  return new FilesystemArtifactStore({
    stateRoot: root,
    maxArtifactBytes: options.maxArtifactBytes ?? 1024,
    maxTotalArtifactBytes: options.maxTotalArtifactBytes ?? 4096,
    minFreeBytes: options.minFreeBytes ?? 0,
    ...(options.hooks ? { hooks: options.hooks } : {}),
    ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
  });
}

function sha256(content: Uint8Array): ArtifactHash {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

describe("FilesystemArtifactStore", () => {
  it("rejects symlink state roots and invokes Windows ACL hooks", () => {
    const parent = tempRoot();
    const state = path.join(parent, "state");
    const link = path.join(parent, "state-link");
    mkdirSync(state);
    symlinkSync(state, link, "dir");

    expect(() => store(link)).toThrow("State directory must not be a symlink");

    let aclCalls = 0;
    const artifactStore = store(path.join(parent, "windows-state"), {
      stateDirectoryHooks: { platform: "win32", ensureWindowsAcl: () => { aclCalls += 1; } },
    });
    artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    artifactStore.scanOrphans({ referencedArtifacts: [] });
    expect(aclCalls).toBeGreaterThanOrEqual(3);
  });

  it("rejects operations after state root is replaced by a symlink", () => {
    const parent = tempRoot();
    const state = path.join(parent, "state");
    const artifactStore = store(state);
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const outside = path.join(parent, "outside");
    mkdirSync(outside);
    rmSync(state, { recursive: true, force: true });
    symlinkSync(outside, state, "dir");

    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("again") })).toThrow(
      ArtifactStoreTerminalFailureError,
    );
    expect(() => artifactStore.verify(reference)).toThrow(ArtifactStoreTerminalFailureError);
    expect(() => artifactStore.read(reference)).toThrow(ArtifactStoreTerminalFailureError);
    expect(() => artifactStore.scanOrphans({ referencedArtifacts: [] })).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("writes, syncs, renames, syncs the parent directory, and verifies before returning", () => {
    const root = tempRoot();
    const events: string[] = [];
    const artifactStore = store(root, {
      hooks: {
        randomUuid: () => "uuid-1",
        syncFile(filePath) {
          events.push(`syncFile:${path.basename(filePath)}`);
        },
        rename(from, to) {
          events.push(`rename:${path.basename(from)}:${path.basename(to)}`);
          renameSync(from, to);
        },
        syncDirectory(directoryPath) {
          events.push(`syncDirectory:${path.basename(directoryPath)}`);
        },
      },
    });

    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });

    expect(reference.hash).toBe(sha256(Buffer.from("hello")));
    expect(reference.sizeBytes).toBe(5);
    expect(events.some((event) => event.startsWith("syncFile:"))).toBe(true);
    expect(events.some((event) => event.startsWith("rename:"))).toBe(true);
    expect(events.at(-1)).toBe(`syncDirectory:${path.basename(path.dirname(path.resolve(root, reference.relativePath)))}`);
    expect(Buffer.from(artifactStore.read(reference)).toString("utf8")).toBe("hello");
  });

  it("reuses an existing artifact with matching hash and size", () => {
    const artifactStore = store();
    const content = Buffer.from("same");

    const first = artifactStore.put({ threadId: THREAD_ID, content });
    const second = artifactStore.put({ threadId: THREAD_ID, content });

    expect(second).toEqual(first);
    expect(artifactStore.scanOrphans({ referencedArtifacts: [] }).totalArtifactsScanned).toBe(1);
  });

  it("rejects per-artifact size limit without entering terminal failure", () => {
    const artifactStore = store(tempRoot(), { maxArtifactBytes: 3 });

    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("four") })).toThrow(
      ArtifactStoreLimitError,
    );
    expect(artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("ok") }).sizeBytes).toBe(2);
  });

  it("rejects global quota without publishing another artifact", () => {
    const artifactStore = store(tempRoot(), { maxTotalArtifactBytes: 5 });

    const first = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("1234") });

    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("56") })).toThrow(
      ArtifactStoreLimitError,
    );
    expect(artifactStore.scanOrphans({ referencedArtifacts: [first] }).totalArtifactsScanned).toBe(1);
  });

  it("rejects when disk free space would fall below the reserve", () => {
    const artifactStore = store(tempRoot(), {
      minFreeBytes: 10,
      hooks: { statfs: () => ({ bavail: 1, bsize: 12 }) },
    });

    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("abc") })).toThrow(
      ArtifactStoreLimitError,
    );
  });

  it("enters sticky terminal failure when file sync fails", () => {
    const artifactStore = store(tempRoot(), {
      hooks: {
        syncFile() {
          throw new Error("sync failed");
        },
      },
    });

    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") })).toThrow(
      ArtifactStoreTerminalFailureError,
    );
    expect(() => artifactStore.scanOrphans({ referencedArtifacts: [] })).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("enters sticky terminal failure when rename fails", () => {
    const artifactStore = store(tempRoot(), {
      hooks: {
        rename() {
          throw new Error("rename failed");
        },
      },
    });

    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") })).toThrow(
      ArtifactStoreTerminalFailureError,
    );
    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("again") })).toThrow(
      ArtifactStoreTerminalFailureError,
    );
  });

  it("enters sticky terminal failure when parent directory sync fails", () => {
    let failOnArtifactDirectory = false;
    const artifactStore = store(tempRoot(), {
      hooks: {
        syncDirectory(directoryPath) {
          if (failOnArtifactDirectory && path.basename(directoryPath).length === 2) {
            throw new Error("directory sync failed");
          }
        },
      },
    });
    failOnArtifactDirectory = true;

    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") })).toThrow(
      ArtifactStoreTerminalFailureError,
    );
  });

  it("fails closed on final path symlink conflict", () => {
    const root = tempRoot();
    const content = Buffer.from("hello");
    const hash = sha256(content);
    const finalPath = threadArtifactPath(root, THREAD_ID, hash);
    mkdirSync(path.dirname(finalPath), { recursive: true });
    const target = path.join(root, "target");
    writeFileSync(target, "target");
    rmSync(finalPath, { force: true });
    symlinkSync(target, finalPath);
    const artifactStore = store(root);

    expect(() => artifactStore.put({ threadId: THREAD_ID, content })).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("fails closed when an artifact directory component is a symlink", () => {
    const root = tempRoot();
    const threadDirectory = path.join(root, "threads", encodeURIComponent(THREAD_ID));
    mkdirSync(threadDirectory, { recursive: true });
    const outside = path.join(root, "outside-artifacts");
    mkdirSync(outside);
    symlinkSync(outside, path.join(threadDirectory, "artifacts"), "dir");
    const artifactStore = store(root);

    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") })).toThrow(
      ArtifactStoreTerminalFailureError,
    );
    expect(existsSync(path.join(outside, "sha256"))).toBe(false);
  });

  it("fails closed when an existing target has the wrong content", () => {
    const root = tempRoot();
    const content = Buffer.from("hello");
    const finalPath = threadArtifactPath(root, THREAD_ID, sha256(content));
    mkdirSync(path.dirname(finalPath), { recursive: true });
    writeFileSync(finalPath, "wrong");
    const artifactStore = store(root);

    expect(() => artifactStore.put({ threadId: THREAD_ID, content })).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("fails closed when scanning a symlink threads root", () => {
    const root = tempRoot();
    const artifactStore = store(root);
    const outside = path.join(root, "outside-threads");
    mkdirSync(outside);
    rmSync(path.join(root, "threads"), { recursive: true, force: true });
    symlinkSync(outside, path.join(root, "threads"), "dir");

    expect(() => artifactStore.scanOrphans({ referencedArtifacts: [] })).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("reports orphan and temporary artifacts without deleting them", () => {
    const artifactStore = store();
    const referenced = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("referenced") });
    const orphan = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("orphan") });
    const tempPath = path.join(path.dirname(path.resolve(tempRoots[0]!, orphan.relativePath)), ".leftover.tmp");
    writeFileSync(tempPath, "temp");

    const report = artifactStore.scanOrphans({ referencedArtifacts: [referenced] });

    expect(report.totalArtifactsScanned).toBe(2);
    expect(report.orphanArtifacts.map((reference) => reference.relativePath)).toEqual([orphan.relativePath]);
    expect(report.temporaryArtifacts).toContain(path.relative(tempRoots[0]!, tempPath).split(path.sep).join(path.posix.sep));
    expect(existsSync(tempPath)).toBe(true);
  });

  it("fails closed when verifying a missing artifact", () => {
    const artifactStore = store();
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    rmSync(path.resolve(tempRoots[0]!, reference.relativePath));

    expect(() => artifactStore.verify(reference)).toThrow(ArtifactStoreTerminalFailureError);
    expect(() => artifactStore.read(reference)).toThrow(ArtifactStoreTerminalFailureError);
  });
});
