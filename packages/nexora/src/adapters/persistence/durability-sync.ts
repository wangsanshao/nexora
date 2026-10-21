import { closeSync, fsyncSync, openSync, renameSync } from "node:fs";

export interface DurabilitySyncHooks {
  readonly syncFile?: (filePath: string) => void;
  readonly syncDirectory?: (directoryPath: string) => void;
  readonly rename?: (from: string, to: string) => void;
}

export function syncFileStrict(filePath: string, hooks: DurabilitySyncHooks = {}): void {
  if (hooks.syncFile) {
    hooks.syncFile(filePath);
    return;
  }
  const fd = openSync(filePath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function syncDirectoryStrict(directoryPath: string, hooks: DurabilitySyncHooks = {}): void {
  if (hooks.syncDirectory) {
    hooks.syncDirectory(directoryPath);
    return;
  }
  const fd = openSync(directoryPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function renameStrict(from: string, to: string, hooks: DurabilitySyncHooks = {}): void {
  if (hooks.rename) {
    hooks.rename(from, to);
    return;
  }
  renameSync(from, to);
}
