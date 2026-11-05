import { describe, expect, it } from "vitest";

import {
  durabilityAtLeast,
  durabilityTierRank,
  durabilityTiers,
  isDurabilityTier,
  isLocalFilesystem,
} from "../../src/domain/durability.js";

describe("durability tiers", () => {
  it("orders tiers strictly", () => {
    expect(durabilityTiers).toEqual(["none", "process-crash", "os-crash"]);
    expect(durabilityTierRank("none")).toBeLessThan(durabilityTierRank("process-crash"));
    expect(durabilityTierRank("process-crash")).toBeLessThan(durabilityTierRank("os-crash"));
    expect(durabilityAtLeast("process-crash", "process-crash")).toBe(true);
    expect(durabilityAtLeast("none", "process-crash")).toBe(false);
    expect(durabilityAtLeast("os-crash", "process-crash")).toBe(true);
    expect(durabilityAtLeast("process-crash", "os-crash")).toBe(false);
  });

  it("accepts only declared tier names", () => {
    for (const tier of durabilityTiers) expect(isDurabilityTier(tier)).toBe(true);
    for (const value of ["", "none ", "PROCESS-CRASH", null, 1]) expect(isDurabilityTier(value)).toBe(false);
  });

  it("recognizes only whitelisted local filesystems", () => {
    expect(isLocalFilesystem("darwin", 0x1a)).toBe(true);
    expect(isLocalFilesystem("darwin", 0x11)).toBe(false); // HFS+ is not in the matrix
    expect(isLocalFilesystem("darwin", 0x517b)).toBe(false); // SMB
    expect(isLocalFilesystem("linux", 0xef53)).toBe(true); // ext2/3/4
    expect(isLocalFilesystem("linux", 0x58465342)).toBe(true); // xfs
    expect(isLocalFilesystem("linux", 0x9123683e)).toBe(true); // btrfs
    expect(isLocalFilesystem("linux", 0x6969)).toBe(false); // nfs
    expect(isLocalFilesystem("win32", 0x1a)).toBe(false);
    expect(isLocalFilesystem("darwin", null)).toBe(false);
    expect(isLocalFilesystem("darwin", Number.NaN)).toBe(false);
  });
});
