import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { probeStateDurabilityCapability } from "../../../src/adapters/persistence/state-durability-probe.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./test-state-directory-hooks.js";

let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-state-probe-"));
  tempRoots.push(root);
  return root;
}

describe("probeStateDurabilityCapability", () => {
  it("claims os-crash durability on macOS APFS with crash-injection evidence", () => {
    const capability = probeStateDurabilityCapability({
      stateRoot: tempRoot(),
      hooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
      platform: "darwin",
      readFilesystemType: () => 0x1a,
    });

    expect(capability).toMatchObject({
      tier: "os-crash",
      reasonCode: null,
      statePathProbe: {
        primitiveProbeVerified: true,
        fileSyncVerified: true,
        directorySyncVerified: true,
        atomicRenameVerified: true,
        osCrashEvidence: {
          platform: "darwin",
          filesystemType: 0x1a,
          tier: "os-crash",
        },
      },
    });
  });

  it("claims process-crash durability on a local filesystem without os-crash evidence", () => {
    const capability = probeStateDurabilityCapability({
      stateRoot: tempRoot(),
      hooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
      platform: "linux",
      readFilesystemType: () => 0xef53,
    });

    expect(capability).toMatchObject({
      tier: "process-crash",
      reasonCode: null,
      statePathProbe: {
        primitiveProbeVerified: true,
        fileSyncVerified: true,
        directorySyncVerified: true,
        atomicRenameVerified: true,
        osCrashEvidence: null,
      },
    });
  });

  it("refuses to claim a tier on a filesystem it cannot identify", () => {
    const capability = probeStateDurabilityCapability({
      stateRoot: tempRoot(),
      hooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
      platform: "darwin",
      readFilesystemType: () => 0x517b,
    });

    expect(capability).toMatchObject({
      tier: "none",
      reasonCode: "durability_local_filesystem_unverified",
      statePathProbe: {
        primitiveProbeVerified: true,
        fileSyncVerified: true,
        directorySyncVerified: true,
        atomicRenameVerified: true,
      },
    });
  });

  it("does not claim a tier on Windows even when the primitives work", () => {
    const capability = probeStateDurabilityCapability({
      stateRoot: tempRoot(),
      hooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
      platform: "win32",
      readFilesystemType: () => 0x1a,
    });

    expect(capability).toMatchObject({ tier: "none", reasonCode: "durability_local_filesystem_unverified" });
  });

  it("fails closed when directory sync is unverified", () => {
    const capability = probeStateDurabilityCapability({
      stateRoot: tempRoot(),
      stateDirectoryHooks: testStateDirectoryHooks,
      hooks: {
        ...testDurabilityHooks,
        syncDirectory() {
          throw new Error("directory sync failed");
        },
      },
    });

    expect(capability).toMatchObject({
      tier: "none",
      reasonCode: "state_directory_sync_unverified",
      statePathProbe: {
        primitiveProbeVerified: false,
        directorySyncVerified: false,
      },
    });
  });
});
