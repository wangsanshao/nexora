import type { CrashInjectionEvidence } from "../../domain/durability.js";

/**
 * Static os-crash evidence matrix.
 *
 * A platform + filesystem combination appears here only when both layers of
 * os-crash evidence hold (see `CrashInjectionEvidence`):
 *
 * 1. the barrier primitives are power-loss safe on that platform; and
 * 2. the crash-injection harness (`test/adapters/persistence/crash-injection.test.ts`)
 *    has actually run and verified journal-prefix recovery.
 *
 * macOS (darwin) + APFS (0x1a) is the only declared entry today. Its primitive
 * layer is ADR-0057: Node's `fsyncSync`/`fdatasyncSync` both bottom out in
 * libuv `uv__fs_fsync`, which on `__APPLE__` issues `fcntl(fd, F_FULLFSYNC)`
 * (falling back to `F_BARRIERFSYNC` then `fsync()`), and Apple's fsync(2) man
 * page defines `F_FULLFSYNC` as flushing buffered data to permanent storage.
 * Directory fsync uses the same `fsyncSync` primitive, so the rename parent
 * directory entry is covered too.
 *
 * Linux (ext4/xfs/btrfs) is intentionally absent: `fsync`/`fdatasync` semantics
 * there are documented as power-loss safe, but the fault-injection layer still
 * needs `dm-flakey` `drop_writes` (requires root + a dedicated block device),
 * which is not automatable in the single-machine CI environment yet. Until that
 * evidence lands, Linux stays at `process-crash`.
 *
 * Adding or removing an entry must be accompanied by an ADR update and a real
 * run of the crash-injection harness for that combination; an entry whose
 * harness no longer passes must be removed immediately (fail closed).
 */
const osCrashEvidenceMatrix: readonly CrashInjectionEvidence[] = Object.freeze([
  Object.freeze({
    platform: "darwin",
    filesystemType: 0x1a, // APFS
    tier: "os-crash",
    method: "F_FULLFSYNC (libuv uv__fs_fsync) + SIGKILL fault-injection",
    scope: "barrier-covered journal prefix survives OS crash / power loss on APFS",
  }),
]);

export function osCrashEvidenceFor(
  platform: NodeJS.Platform,
  filesystemType: number | null,
): CrashInjectionEvidence | null {
  if (filesystemType === null || !Number.isFinite(filesystemType)) return null;
  return osCrashEvidenceMatrix.find(
    (evidence) => evidence.platform === platform && evidence.filesystemType === filesystemType,
  ) ?? null;
}

export function hasOsCrashEvidence(platform: NodeJS.Platform, filesystemType: number | null): boolean {
  return osCrashEvidenceFor(platform, filesystemType) !== null;
}
