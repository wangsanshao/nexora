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
