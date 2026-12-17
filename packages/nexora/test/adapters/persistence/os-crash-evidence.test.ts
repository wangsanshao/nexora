import { describe, expect, it } from "vitest";

import { hasOsCrashEvidence, osCrashEvidenceFor } from "../../../src/adapters/persistence/os-crash-evidence.js";

describe("os-crash evidence matrix", () => {
  it("declares macOS APFS and keeps Linux/Windows at process-crash", () => {
    expect(osCrashEvidenceFor("darwin", 0x1a)?.tier).toBe("os-crash");
    expect(osCrashEvidenceFor("darwin", 0x1a)?.method).toMatch(/F_FULLFSYNC/);
    // Linux ext4/xfs/btrfs stay absent until dm-flakey evidence lands.
    expect(osCrashEvidenceFor("linux", 0xef53)).toBeNull();
    expect(osCrashEvidenceFor("linux", 0x58465342)).toBeNull();
    expect(osCrashEvidenceFor("linux", 0x9123683e)).toBeNull();
    // Windows and unidentifiable filesystems never qualify.
    expect(osCrashEvidenceFor("win32", 0x1a)).toBeNull();
    expect(osCrashEvidenceFor("darwin", 0x11)).toBeNull(); // HFS+ is not in the matrix
  });

  it("rejects a null or non-finite filesystem type", () => {
    expect(osCrashEvidenceFor("darwin", null)).toBeNull();
    expect(osCrashEvidenceFor("darwin", Number.NaN)).toBeNull();
  });

  it("hasOsCrashEvidence mirrors the matrix", () => {
    expect(hasOsCrashEvidence("darwin", 0x1a)).toBe(true);
    expect(hasOsCrashEvidence("linux", 0xef53)).toBe(false);
    expect(hasOsCrashEvidence("darwin", null)).toBe(false);
  });
});
