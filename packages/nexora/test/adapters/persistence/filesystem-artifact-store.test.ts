import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, promises as fsPromises, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { FilesystemArtifactStore } from "../../../src/adapters/persistence/filesystem-artifact-store.js";
import { threadArtifactPath } from "../../../src/adapters/persistence/state-directory.js";
import { threadId } from "../../../src/domain/model.js";
import {
  ArtifactStoreBusyError,
  ArtifactStoreLimitError,
  ArtifactStoreTerminalFailureError,
  type ArtifactHash,
  type ArtifactReference,
} from "../../../src/ports/artifact-store.js";

import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

const THREAD_ID = threadId("thread-1");
let tempRoots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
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
    ...(options.maxScanEntries === undefined ? {} : { maxScanEntries: options.maxScanEntries }),
    ...(options.maxScanDepth === undefined ? {} : { maxScanDepth: options.maxScanDepth }),
    hooks: { ...testDurabilityHooks, ...options.hooks },
    stateDirectoryHooks: { ...testStateDirectoryHooks, ...options.stateDirectoryHooks },
  });
}

function sha256(content: Uint8Array): ArtifactHash {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function interceptReads(onRead: (buffer: Buffer, bytesRead: number, requested: number) => void) {
  const handles: FileHandle[] = [];
  const originalOpen = fsPromises.open;
  const open = vi.spyOn(fsPromises, "open").mockImplementation(async (filePath, flags, mode) => {
    const handle = await originalOpen(filePath, flags, mode);
    handles.push(handle);
    const originalRead = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation((async (buffer: Buffer, offset: number, length: number, position: number) => {
      const result = await originalRead(buffer, offset, length, position);
      onRead(buffer, result.bytesRead, length);
      return result;
    }) as typeof handle.read);
    return handle;
  });
  return { handles, open };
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
    artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] });
    expect(aclCalls).toBeGreaterThanOrEqual(3);
  });

  it("rejects operations after state root is replaced by a symlink", async () => {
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
    await expect(artifactStore.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(() => artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] })).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("writes, syncs, renames, syncs the parent directory, and verifies before returning", async () => {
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
    expect(events).toContain(`syncDirectory:${path.basename(path.dirname(path.resolve(root, reference.relativePath)))}`);
    expect(events.at(-1)).toBe(`syncDirectory:${path.basename(root)}`);
    expect(Buffer.from(await artifactStore.read(reference)).toString("utf8")).toBe("hello");
  });

  it("reads bounded descriptor chunks and returns the exact bytes that were hashed", async () => {
    const content = Buffer.alloc(128 * 1024, 0x61);
    const artifactStore = store(tempRoot(), { maxArtifactBytes: content.length, maxTotalArtifactBytes: content.length });
    const reference = artifactStore.put({ threadId: THREAD_ID, content });
    const requests: number[] = [];
    const { handles, open } = interceptReads((_buffer, _bytes, requested) => { requests.push(requested); });

    expect(Buffer.from(await artifactStore.read(reference))).toEqual(content);
    expect(requests).toEqual([64 * 1024, 64 * 1024, 1]);
    expect(open).toHaveBeenCalledTimes(1);
    if (constants.O_NOFOLLOW) expect(Number(open.mock.calls[0]![1]) & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
    expect(handles[0]!.fd).toBe(-1);
  });

  it("hashes the returned descriptor buffer, not an earlier pathname read", async () => {
    const artifactStore = store();
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const { handles } = interceptReads((buffer, bytesRead) => { if (bytesRead > 0) buffer[0] = 0x78; });
    await expect(artifactStore.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(handles[0]!.fd).toBe(-1);
    expect(() => artifactStore.verify(reference)).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("rejects artifact growth during a chunk read without exceeding cap plus one", async () => {
    const root = tempRoot();
    const artifactStore = store(root, { maxArtifactBytes: 5 });
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    let totalBytes = 0;
    const { handles } = interceptReads((_buffer, bytesRead) => {
      totalBytes += bytesRead;
      if (totalBytes === 5) appendFileSync(path.resolve(root, reference.relativePath), "oversized");
    });
    await expect(artifactStore.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(totalBytes).toBe(6);
    expect(handles[0]!.fd).toBe(-1);
  });

  it("rejects same-content pathname replacement while the descriptor is open", async () => {
    const root = tempRoot();
    const artifactStore = store(root);
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const filePath = path.resolve(root, reference.relativePath);
    let replaced = false;
    const { handles } = interceptReads(() => {
      if (replaced) return;
      replaced = true;
      renameSync(filePath, `${filePath}.retained`);
      writeFileSync(filePath, "hello", { mode: 0o600 });
    });
    await expect(artifactStore.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(handles[0]!.fd).toBe(-1);
  });

  it("rejects hard links introduced while reading", async () => {
    const root = tempRoot();
    const artifactStore = store(root);
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const filePath = path.resolve(root, reference.relativePath);
    let linked = false;
    const { handles } = interceptReads(() => {
      if (!linked) { linked = true; linkSync(filePath, `${filePath}.linked`); }
    });
    await expect(artifactStore.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(handles[0]!.fd).toBe(-1);
  });

  it.runIf(process.platform !== "win32")("rejects descriptor privacy changes while reading", async () => {
    const root = tempRoot();
    const artifactStore = store(root);
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const { handles } = interceptReads(() => { chmodSync(path.resolve(root, reference.relativePath), 0o644); });
    await expect(artifactStore.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(handles[0]!.fd).toBe(-1);
  });

  it("rejects a symlink introduced between pathname checks and open", async () => {
    const root = tempRoot();
    const artifactStore = store(root);
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const filePath = path.resolve(root, reference.relativePath);
    const originalOpen = fsPromises.open;
    vi.spyOn(fsPromises, "open").mockImplementation(async (targetPath, flags, mode) => {
      renameSync(filePath, `${filePath}.retained`);
      symlinkSync(`${filePath}.retained`, filePath);
      return originalOpen(targetPath, flags, mode);
    });
    await expect(artifactStore.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
  });

  it("honors abort between chunks, closes the descriptor and does not poison the store", async () => {
    const artifactStore = store();
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const { handles } = interceptReads(() => { controller.abort(reason); });
    await expect(artifactStore.read(reference, controller.signal)).rejects.toBe(reason);
    expect(handles[0]!.fd).toBe(-1);
    vi.restoreAllMocks();
    expect(Buffer.from(await artifactStore.read(reference)).toString()).toBe("hello");
    const alreadyAborted = AbortSignal.abort(reason);
    await expect(artifactStore.read(reference, alreadyAborted)).rejects.toBe(reason);
    expect(artifactStore.verify(reference).verified).toBe(true);
  });

  it("rejects oversized files before descriptor read in async and synchronous verification", async () => {
    const root = tempRoot();
    const writer = store(root);
    const reference = writer.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const limited = store(root, { maxArtifactBytes: 4 });
    const open = vi.spyOn(fsPromises, "open");
    await expect(limited.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
    expect(open).not.toHaveBeenCalled();
    const syncLimited = store(root, { maxArtifactBytes: 4 });
    expect(() => syncLimited.verify(reference)).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("reuses an existing artifact with matching hash and size", () => {
    const artifactStore = store();
    const content = Buffer.from("same");

    const first = artifactStore.put({ threadId: THREAD_ID, content });
    const second = artifactStore.put({ threadId: THREAD_ID, content });

    expect(second).toEqual(first);
    expect(artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] }).totalArtifactsScanned).toBe(1);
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
    expect(artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [first] }).totalArtifactsScanned).toBe(1);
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
    expect(() => artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] })).toThrow(ArtifactStoreTerminalFailureError);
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

    expect(() => artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] })).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("reports orphan and temporary artifacts without deleting them", () => {
    const artifactStore = store();
    const referenced = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("referenced") });
    const orphan = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("orphan") });
    const tempPath = path.join(path.dirname(path.resolve(tempRoots[0]!, orphan.relativePath)), ".leftover.tmp");
    writeFileSync(tempPath, "temp", { mode: 0o600 });

    const report = artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [referenced] });

    expect(report.totalArtifactsScanned).toBe(2);
    expect(report.orphanArtifacts.map((reference) => reference.relativePath)).toEqual([orphan.relativePath]);
    expect(report.temporaryArtifacts).toContain(path.relative(tempRoots[0]!, tempPath).split(path.sep).join(path.posix.sep));
    expect(existsSync(tempPath)).toBe(true);
  });

  it("scopes orphan reports to the explicit thread including an empty thread", () => {
    const artifactStore = store();
    const otherId = threadId("thread-other");
    artifactStore.put({ threadId: otherId, content: Buffer.from("other-thread") });
    const mine = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("mine") });
    expect(artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [mine] })).toMatchObject({ totalArtifactsScanned: 1, orphanArtifacts: [] });
    expect(artifactStore.scanOrphans({ threadId: threadId("empty-thread"), referencedArtifacts: [] })).toMatchObject({ totalArtifactsScanned: 0, orphanArtifacts: [] });
  });

  it("accounts retained temporary bytes across threads in global quota", () => {
    const root = tempRoot();
    const artifactStore = store(root, { maxTotalArtifactBytes: 8 });
    const first = artifactStore.put({ threadId: threadId("other-thread"), content: Buffer.from("1234") });
    const leftover = path.join(path.dirname(path.resolve(root, first.relativePath)), ".crash.tmp");
    writeFileSync(leftover, "123", { mode: 0o600 });
    expect(() => artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("12") })).toThrow(ArtifactStoreLimitError);
    expect(existsSync(leftover)).toBe(true);
    expect(artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("1") }).sizeBytes).toBe(1);
  });

  it("rejects a concurrent cross-thread quota mutation and never takes over an existing marker", () => {
    const root = tempRoot();
    const contender = store(root);
    let conflict: unknown;
    const owner = store(root, { hooks: { syncFile() {
      try { contender.put({ threadId: threadId("other-thread"), content: Buffer.from("other") }); }
      catch (error) { conflict = error; }
    } } });
    owner.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    expect(conflict).toBeInstanceOf(ArtifactStoreBusyError);
    expect(contender.put({ threadId: threadId("other-thread"), content: Buffer.from("other") }).sizeBytes).toBe(5);
    const marker = path.join(root, ".nexora-artifact-quota-lock");
    mkdirSync(marker, { mode: 0o700 });
    expect(() => contender.put({ threadId: THREAD_ID, content: Buffer.from("again") })).toThrow(ArtifactStoreBusyError);
    expect(existsSync(marker)).toBe(true);
  });

  it("bounds scan entries without deleting retained artifacts", () => {
    const root = tempRoot();
    const writer = store(root);
    const reference = writer.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    const limited = store(root, { maxScanEntries: 2 });
    expect(() => limited.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] })).toThrow(ArtifactStoreLimitError);
    expect(existsSync(path.resolve(root, reference.relativePath))).toBe(true);
  });

  it("bounds scan depth without recursion overflow", () => {
    const root = tempRoot();
    const artifactStore = store(root);
    artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    mkdirSync(path.join(root, "threads", THREAD_ID, "artifacts", "a", "b", "c", "d", "e"), { recursive: true, mode: 0o700 });
    expect(() => artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] })).toThrow(ArtifactStoreLimitError);
  });

  it.runIf(process.platform !== "win32")("rechecks artifact directory and file privacy on every operation", () => {
    const root = tempRoot();
    const artifactStore = store(root);
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    chmodSync(path.dirname(path.resolve(root, reference.relativePath)), 0o755);
    expect(() => artifactStore.verify(reference)).toThrow(ArtifactStoreTerminalFailureError);
    chmodSync(path.dirname(path.resolve(root, reference.relativePath)), 0o700);
    const reloaded = store(root);
    chmodSync(path.resolve(root, reference.relativePath), 0o644);
    expect(() => reloaded.verify(reference)).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("fails closed on hash-corrupted orphan data rather than treating corruption as a normal crash window", () => {
    const root = tempRoot();
    const artifactStore = store(root);
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    writeFileSync(path.resolve(root, reference.relativePath), "wrong");
    expect(() => artifactStore.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] })).toThrow(ArtifactStoreTerminalFailureError);
  });

  it("fails closed when verifying a missing artifact", async () => {
    const artifactStore = store();
    const reference = artifactStore.put({ threadId: THREAD_ID, content: Buffer.from("hello") });
    rmSync(path.resolve(tempRoots[0]!, reference.relativePath));

    expect(() => artifactStore.verify(reference)).toThrow(ArtifactStoreTerminalFailureError);
    await expect(artifactStore.read(reference)).rejects.toBeInstanceOf(ArtifactStoreTerminalFailureError);
  });
});
