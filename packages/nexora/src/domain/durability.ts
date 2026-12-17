/**
 * Durability tiers for real side effects.
 *
 * `none` means nothing is claimed: write/process/network tools must be refused.
 * `process-crash` means a barrier-covered journal prefix survives a killed
 * process, so `executionStarted` and terminal outputs are not lost when the
 * agent dies. It says nothing about an OS crash or power loss, where the record
 * can disappear while the side effect already reached disk.
 * `os-crash` is reserved for combinations with crash-injection evidence; no
 * platform currently qualifies.
 */

export const durabilityTiers = Object.freeze(["none", "process-crash", "os-crash"] as const);
export type DurabilityTier = (typeof durabilityTiers)[number];

export function isDurabilityTier(value: unknown): value is DurabilityTier {
  return typeof value === "string" && (durabilityTiers as readonly string[]).includes(value);
}

export function durabilityTierRank(tier: DurabilityTier): number {
  return durabilityTiers.indexOf(tier);
}

export function durabilityAtLeast(available: DurabilityTier, required: DurabilityTier): boolean {
  return durabilityTierRank(available) >= durabilityTierRank(required);
}

/** Filesystem magic values we are willing to call local for durability purposes. */
const localFilesystemTypes: Readonly<Record<string, readonly number[]>> = Object.freeze({
  // APFS only: HFS+ is legacy and not part of the verified matrix.
  darwin: Object.freeze([0x1a]),
  // ext2/3/4 share 0xEF53; xfs and btrfs are added explicitly.
  linux: Object.freeze([0xef53, 0x58465342, 0x9123683e]),
});

/**
 * Windows has no statfs-based mount evidence in this matrix, so it stays
 * out of the local whitelist rather than guessing.
 */
export function isLocalFilesystem(platform: NodeJS.Platform, filesystemType: number | null): boolean {
  if (filesystemType === null || !Number.isFinite(filesystemType)) return false;
  return localFilesystemTypes[platform]?.includes(filesystemType) ?? false;
}

export interface DurabilityCapability {
  readonly tier: DurabilityTier;
  /** Null when `tier` is `process-crash` or `os-crash`. */
  readonly reasonCode: string | null;
}

/**
 * Crash-injection evidence for one platform + filesystem combination.
 *
 * `os-crash` is claimable only when two independent layers both hold:
 *
 * 1. **Primitive semantics**: the barrier primitives (file fsync, directory
 *    fsync, atomic rename) are backed by a power-loss-safe sync primitive on
 *    that platform. On macOS every Node fsync goes through libuv's
 *    `uv__fs_fsync`, which issues `fcntl(fd, F_FULLFSYNC)` (ADR-0057), so a
 *    successful barrier has flushed to stable media.
 * 2. **Fault-injection evidence**: the journal recovery code path survives a
 *    real injected crash and replays the longest contiguous valid prefix
 *    (verified by `test/adapters/persistence/crash-injection.test.ts`).
 *
 * SIGKILL injection alone proves only the recovery code path, not OS-crash
 * safety: it leaves the page cache intact. The primitive-semantics layer is
 * the load-bearing half and must be cited from source, not timing.
 */
export interface CrashInjectionEvidence {
  readonly platform: NodeJS.Platform;
  readonly filesystemType: number;
  readonly tier: "os-crash";
  /** How the evidence was produced: the sync primitive plus the injection method. */
  readonly method: string;
  /** What the evidence covers. */
  readonly scope: string;
}
