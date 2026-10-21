import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { probeStateDurabilityCapability } from "../../../src/adapters/persistence/state-durability-probe.js";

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
    const capability = probeStateDurabilityCapability({ stateRoot: tempRoot() });

    expect(capability).toMatchObject({
      verified: false,
      reasonCode: "production_durability_unverified",
      statePathProbe: {
        primitiveProbeVerified: true,
        fileSyncVerified: true,
        directorySyncVerified: true,
        atomicRenameVerified: true,
      },
    });
  });

  it("fails closed when directory sync is unverified", () => {
    const capability = probeStateDurabilityCapability({
      stateRoot: tempRoot(),
      hooks: {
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
});
