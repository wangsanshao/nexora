import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";

import { syncDirectoryIfSupported, type DurabilitySyncHooks } from "./durability-sync.js";

export interface BackupProjectionDatabaseOptions {
  readonly databasePath: string;
  readonly backupDirectory: string;
  readonly maxBackups?: number;
  readonly now?: () => number;
  readonly durabilityHooks?: DurabilitySyncHooks;
}

export interface ProjectionBackupInfo {
  readonly backupDirectory: string;
  readonly files: readonly string[];
}

const defaultMaxBackups = 3;
const sidecarSuffixes = ["", "-wal", "-shm"];

/**
 * Copies a corrupt projection database (and its WAL/SHM sidecars) into a
 * bounded, private backup directory before the caller recreates it. Backups are
 * diagnostic artifacts: they inherit the state directory privacy rules and are
 * pruned to the newest `maxBackups` snapshots.
 */
export function backupProjectionDatabase(options: BackupProjectionDatabaseOptions): ProjectionBackupInfo {
  const maxBackups = options.maxBackups ?? defaultMaxBackups;
  if (!Number.isSafeInteger(maxBackups) || maxBackups <= 0) {
    throw new RangeError("maxBackups must be a positive safe integer");
  }
  const now = options.now ?? Date.now;
  if (existsSync(options.backupDirectory) && lstatSync(options.backupDirectory).isSymbolicLink()) {
    throw new Error("Projection backup directory must not be a symlink");
  }
  mkdirSync(options.backupDirectory, { recursive: true, mode: 0o700 });
  chmodSync(options.backupDirectory, 0o700);
  const stamp = new Date(now()).toISOString().replaceAll(":", "-").replaceAll(".", "-");
  let target = path.join(options.backupDirectory, stamp);
  for (let suffix = 1; existsSync(target); suffix += 1) {
    target = path.join(options.backupDirectory, `${stamp}-${suffix}`);
  }
  mkdirSync(target, { mode: 0o700 });
  const files: string[] = [];
  for (const suffix of sidecarSuffixes) {
    const source = `${options.databasePath}${suffix}`;
    if (!existsSync(source)) {
      continue;
    }
    const destination = path.join(target, `${path.basename(options.databasePath)}${suffix}`);
    copyFileSync(source, destination);
    chmodSync(destination, 0o600);
    syncFile(destination);
    files.push(path.basename(destination));
  }
  // Diagnostic backups are best-effort: Windows has no directory flush primitive.
  syncDirectoryIfSupported(target, options.durabilityHooks ?? {});
  syncDirectoryIfSupported(options.backupDirectory, options.durabilityHooks ?? {});
  pruneBackups(options.backupDirectory, maxBackups);
  if (files.length === 0) {
    rmSync(target, { recursive: true, force: true });
    throw new Error("Projection database backup found no files to copy");
  }
  return { backupDirectory: target, files };
}

export function listProjectionBackups(backupDirectory: string): readonly string[] {
  if (!existsSync(backupDirectory)) {
    return [];
  }
  return readdirSync(backupDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();
}

function pruneBackups(backupDirectory: string, maxBackups: number): void {
  const backups = listProjectionBackups(backupDirectory);
  for (const name of backups.slice(maxBackups)) {
    rmSync(path.join(backupDirectory, name), { recursive: true, force: true });
  }
}

function syncFile(filePath: string): void {
  const fd = openSync(filePath, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function removeProjectionDatabaseFiles(databasePath: string, durabilityHooks: DurabilitySyncHooks = {}): void {
  for (const suffix of sidecarSuffixes) {
    rmSync(`${databasePath}${suffix}`, { force: true });
  }
  const directory = path.dirname(databasePath);
  if (existsSync(directory) && statSync(directory).isDirectory()) {
    syncDirectoryIfSupported(directory, durabilityHooks);
  }
}
