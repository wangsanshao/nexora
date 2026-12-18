import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, rmdirSync, unlinkSync, writeSync, type Stats } from "node:fs";
import path from "node:path";

import { renameStrict, syncDirectoryStrict, syncFileStrict, type DurabilitySyncHooks } from "../persistence/durability-sync.js";
import {
  assertConfigDirectory,
  canonicalWorkspace,
  configFileError,
  configurationHome,
  maximumConfigFileBytes,
  parseConfigLayer,
  parseTrustDocument,
  projectConfigIdentity,
  readConfigFile,
  readConfigLayer,
  type ConfigFileOptions,
  type ProjectConfigIdentity,
  type TrustDocument,
} from "./config-files.js";

export interface TrustStoreOptions extends ConfigFileOptions {
  readonly durability?: DurabilitySyncHooks;
}

export interface TrustProjectConfigOptions extends TrustStoreOptions {
  readonly expectedHash: string;
}

function sameDirectory(left: Stats, right: Stats): boolean {
  // On Windows `dev` differs between path-based `lstat` (0) and handle-based
  // `fstat` (real volume serial number); `ino` is the stable identity there.
  if (process.platform !== "win32" && left.dev !== right.dev) return false;
  return left.ino === right.ino;
}

function absent(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return false;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return true;
    throw error;
  }
}

function serialize(document: TrustDocument): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(document)}\n`, "utf8");
  if (bytes.length > maximumConfigFileBytes) throw configFileError();
  parseTrustDocument({ bytes, text: bytes.toString("utf8") });
  return bytes;
}

function writePrivateFile(
  filePath: string,
  bytes: Buffer,
  hooks: DurabilitySyncHooks,
  created: (identity: Stats) => void,
): void {
  const fd = openSync(filePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
  let writtenIdentity: Stats;
  try {
    created(fstatSync(fd));
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written === 0) throw configFileError();
      offset += written;
    }
    fsyncSync(fd);
    writtenIdentity = fstatSync(fd);
  } finally {
    closeSync(fd);
  }
  // The hook is additive: file contents have already been flushed through their original descriptor.
  if (hooks.syncFile) syncFileStrict(filePath, hooks);
  const after = lstatSync(filePath);
  if (!after.isFile() || after.nlink !== 1 || !sameDirectory(writtenIdentity, after) ||
    after.size !== bytes.length || after.mtimeMs !== writtenIdentity.mtimeMs || after.ctimeMs !== writtenIdentity.ctimeMs ||
    after.mode !== writtenIdentity.mode || after.uid !== writtenIdentity.uid) throw configFileError();
}

function updateTrust(
  options: TrustStoreOptions,
  update: (document: TrustDocument) => TrustDocument,
  beforePublish: () => void,
  createDirectory: boolean,
): void {
  const hooks = options.durability ?? {};
  let directory: string | undefined;
  let root: string | undefined;
  let rootIdentity: Stats | undefined;
  let directoryIdentity: Stats | undefined;
  let lockIdentity: Stats | undefined;
  let rollback: string | undefined;
  let originalBytes: Buffer | null = null;
  let published = false;
  let recoveryUnconfirmed = false;
  const temporaryFiles = new Map<string, Stats>();
  const assertLocation = (): void => {
    if (root === undefined || directory === undefined || rootIdentity === undefined || directoryIdentity === undefined ||
      !sameDirectory(rootIdentity, assertConfigDirectory(root, false)) ||
      !sameDirectory(directoryIdentity, assertConfigDirectory(directory, true))) throw configFileError();
    if (lockIdentity !== undefined && !sameDirectory(lockIdentity, assertConfigDirectory(path.join(directory, "trust.lock"), true))) {
      throw configFileError();
    }
  };
  try {
    root = configurationHome(options.homeDirectory);
    rootIdentity = assertConfigDirectory(root, false);
    directory = path.join(root, ".nexora");
    if (absent(directory)) {
      if (!createDirectory) return;
      mkdirSync(directory, { mode: 0o700 });
      directoryIdentity = assertConfigDirectory(directory, true);
      syncDirectoryStrict(root, hooks);
    } else {
      directoryIdentity = assertConfigDirectory(directory, true);
    }
    assertLocation();
    const lock = path.join(directory, "trust.lock");
    // No stale-lock takeover: a crashed writer requires explicit operator repair.
    mkdirSync(lock, { mode: 0o700 });
    lockIdentity = assertConfigDirectory(lock, true);
    assertLocation();
    const old = readConfigFile(root, "trust.json", true);
    originalBytes = old?.bytes ?? null;
    const current = parseTrustDocument(old);
    const next = serialize(update(current));
    beforePublish();
    if (old !== null && old.bytes.equals(next)) return;
    if (old === null && !createDirectory && parseTrustDocument({ bytes: next, text: next.toString("utf8") }).entries.length === 0) return;
    readConfigFile(root, "trust.json.bak", true);
    const makeTemporary = (bytes: Buffer): string => {
      assertLocation();
      const file = path.join(directory!, `.trust-${randomUUID()}.tmp`);
      writePrivateFile(file, bytes, hooks, (identity) => { temporaryFiles.set(file, identity); });
      assertLocation();
      return file;
    };
    if (old !== null) {
      const backup = makeTemporary(old.bytes);
      assertLocation();
      renameStrict(backup, path.join(directory, "trust.json.bak"), hooks);
      temporaryFiles.delete(backup);
      syncDirectoryStrict(directory, hooks);
      assertLocation();
      rollback = makeTemporary(old.bytes);
    }
    const pending = makeTemporary(next);
    beforePublish();
    assertLocation();
    const stillCurrent = readConfigFile(root, "trust.json", true);
    if ((old === null) !== (stillCurrent === null) ||
      (old !== null && stillCurrent !== null && !old.bytes.equals(stillCurrent.bytes))) throw configFileError();
    // A rename can complete before its durability helper reports a failure.
    published = true;
    renameStrict(pending, path.join(directory, "trust.json"), hooks);
    temporaryFiles.delete(pending);
    assertLocation();
    syncDirectoryStrict(directory, hooks);
    assertLocation();
  } catch {
    if (published && directory !== undefined && root !== undefined) {
      recoveryUnconfirmed = true;
      try {
        assertLocation();
        if (rollback !== undefined) {
          // Recovery bypasses a failing test/operation hook; the durable backup is retained regardless.
          renameStrict(rollback, path.join(directory, "trust.json"));
          temporaryFiles.delete(rollback);
        } else {
          try {
            unlinkSync(path.join(directory, "trust.json"));
          } catch (error) {
            if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) throw error;
          }
        }
        syncDirectoryStrict(directory);
        assertLocation();
        const restored = readConfigFile(root, "trust.json", true);
        if ((originalBytes === null) !== (restored === null) ||
          (originalBytes !== null && restored !== null && !originalBytes.equals(restored.bytes))) throw configFileError();
        recoveryUnconfirmed = false;
      } catch {
        // Keep the lock and recovery evidence: readers must reject unconfirmed trust.
        throw configFileError();
      }
    }
    throw configFileError();
  } finally {
    if (!recoveryUnconfirmed && directory !== undefined && lockIdentity !== undefined) {
      try {
        assertLocation();
        for (const [temporary, identity] of temporaryFiles) {
          if (!absent(temporary) && sameDirectory(identity, lstatSync(temporary))) unlinkSync(temporary);
        }
        rmdirSync(path.join(directory, "trust.lock"));
      } catch {
        // Do not follow a replaced directory or remove another writer's lock.
      }
    }
  }
}

export function trustProjectConfig(options: TrustProjectConfigOptions): ProjectConfigIdentity {
  let identity: ProjectConfigIdentity | undefined;
  try {
    if (!/^[0-9a-f]{64}$/u.test(options.expectedHash)) throw configFileError();
    const workspace = canonicalWorkspace(options.workspaceRoot);
    if (workspace === configurationHome(options.homeDirectory)) throw configFileError();
    const verifyProject = (): ProjectConfigIdentity => {
      if (canonicalWorkspace(options.workspaceRoot) !== workspace) throw configFileError();
      const file = readConfigLayer(workspace, false);
      if (file === null) throw configFileError();
      parseConfigLayer(file);
      const checked = projectConfigIdentity(workspace, file);
      if (checked.hash !== options.expectedHash) throw configFileError();
      return checked;
    };
    identity = verifyProject();
    updateTrust(options, (document) => ({
      schemaVersion: 1,
      entries: [...document.entries.filter((entry) => entry.workspaceRoot !== workspace), identity!],
    }), () => { verifyProject(); }, true);
    return identity;
  } catch {
    throw configFileError();
  }
}

export function revokeProjectConfig(options: TrustStoreOptions): void {
  try {
    const workspace = canonicalWorkspace(options.workspaceRoot);
    updateTrust(options, (document) => ({
      schemaVersion: 1,
      entries: document.entries.filter((entry) => entry.workspaceRoot !== workspace),
    }), () => {}, false);
  } catch {
    throw configFileError();
  }
}
