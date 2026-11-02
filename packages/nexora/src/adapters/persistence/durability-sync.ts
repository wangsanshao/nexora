import { closeSync, fsyncSync, openSync, renameSync } from "node:fs";

import { createWindowsDurability, type WindowsDurability } from "./windows-durability.js";

export interface DurabilitySyncHooks {
  readonly syncFile?: (filePath: string) => void;
  readonly syncDirectory?: (directoryPath: string) => void;
  readonly rename?: (from: string, to: string) => void;
  /** Test seam; defaults to the real platform. */
  readonly platform?: NodeJS.Platform;
}

/**
 * Windows has no user-mode directory flush primitive: opening a directory handle
 * from Node fails, and FlushFileBuffers needs FILE_FLAG_BACKUP_SEMANTICS. ADR-0031
 * therefore records directory durability as unsupported there; callers keep the
 * file-level fsync and the durability capability stays unverified.
 */
export function supportsDirectorySync(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

let windowsDurability: WindowsDurability | null = null;

function windowsDurabilityBridge(): WindowsDurability {
  windowsDurability ??= createWindowsDurability();
  return windowsDurability;
}

export function syncFileStrict(filePath: string, hooks: DurabilitySyncHooks = {}): void {
  if (hooks.syncFile) {
    hooks.syncFile(filePath);
    return;
  }
  // Windows FlushFileBuffers (fsync) requires a write-capable handle; a read-only
  // descriptor fails with EPERM even for a file this process just wrote.
  const fd = openForFileSync(filePath);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function openForFileSync(filePath: string): number {
  try {
    return openSync(filePath, "r+");
  } catch (error) {
    if (!isPermissionDenied(error)) {
      throw error;
    }
    return openSync(filePath, "r");
  }
}

function isPermissionDenied(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    ["EACCES", "EPERM"].includes(String(error.code));
}

export function syncDirectoryStrict(directoryPath: string, hooks: DurabilitySyncHooks = {}): void {
  if (hooks.syncDirectory) {
    hooks.syncDirectory(directoryPath);
    return;
  }
  if (hooks.platform === "win32") return;
  if (process.platform === "win32") {
    windowsDurabilityBridge().flushDirectory(directoryPath);
    return;
  }
  const fd = openSync(directoryPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function syncDirectoryIfSupported(directoryPath: string, hooks: DurabilitySyncHooks = {}): boolean {
  if (hooks.syncDirectory) {
    try {
      hooks.syncDirectory(directoryPath);
      return true;
    } catch (error) {
      if (isUnsupportedDirectorySync(error)) return false;
      throw error;
    }
  }
  if (hooks.platform === "win32") return false;
  if (process.platform === "win32") {
    try {
      windowsDurabilityBridge().flushDirectory(directoryPath);
      return true;
    } catch {
      return false;
    }
  }
  const fd = openSync(directoryPath, "r");
  try {
    try {
      fsyncSync(fd);
      return true;
    } catch (error) {
      if (isUnsupportedDirectorySync(error)) {
        return false;
      }
      throw error;
    }
  } finally {
    closeSync(fd);
  }
}

function isUnsupportedDirectorySync(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = String(error.code);
  if (["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code)) {
    return true;
  }
  // Windows has no directory flush primitive and reports EPERM/EACCES instead.
  return process.platform === "win32" && ["EPERM", "EACCES"].includes(code);
}

export function renameStrict(from: string, to: string, hooks: DurabilitySyncHooks = {}): void {
  if (hooks.rename) {
    hooks.rename(from, to);
    return;
  }
  if (hooks.platform !== "win32" && process.platform === "win32") {
    // MOVEFILE_WRITE_THROUGH flushes the rename itself, so no directory flush is
    // required afterwards on Windows.
    windowsDurabilityBridge().renameWriteThrough(from, to);
    return;
  }
  renameSync(from, to);
}
