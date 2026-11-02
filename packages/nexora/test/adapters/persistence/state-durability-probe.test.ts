import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { supportsDirectorySync } from "../../../src/adapters/persistence/durability-sync.js";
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
  it("records successful primitive probes without enabling production durability", () => {
    const capability = probeStateDurabilityCapability({
      stateRoot: tempRoot(),
      hooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
    });

    const directorySync = supportsDirectorySync();
    expect(capability).toMatchObject({
      verified: false,
      reasonCode: directorySync ? "production_durability_unverified" : "state_directory_sync_unverified",
      statePathProbe: {
        primitiveProbeVerified: true,
        fileSyncVerified: true,
        directorySyncVerified: directorySync,
        atomicRenameVerified: true,
      },
    });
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
      verified: false,
      reasonCode: "state_directory_sync_unverified",
      statePathProbe: {
        primitiveProbeVerified: false,
        directorySyncVerified: false,
      },
    });
  });

  it("records unsupported directory sync without failing the other primitives", () => {
    const capability = probeStateDurabilityCapability({
      stateRoot: tempRoot(),
      stateDirectoryHooks: testStateDirectoryHooks,
      hooks: { ...testDurabilityHooks, platform: "win32" },
    });

    expect(capability).toMatchObject({
      verified: false,
      reasonCode: "state_directory_sync_unverified",
      statePathProbe: {
        primitiveProbeVerified: true,
        fileSyncVerified: true,
        directorySyncVerified: false,
        atomicRenameVerified: true,
      },
    });
  });
});
