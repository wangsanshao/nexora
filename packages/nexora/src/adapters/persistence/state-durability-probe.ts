import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { type DurabilitySyncHooks, renameStrict, supportsDirectorySync, syncDirectoryStrict, syncFileStrict } from "./durability-sync.js";
import { ensureStateDirectory, type StateDirectoryPlatformHooks } from "./state-directory.js";

export interface StateDurabilityProbeResult {
  readonly stateRoot: string;
  readonly primitiveProbeVerified: boolean;
  readonly fileSyncVerified: boolean;
  readonly directorySyncVerified: boolean;
  readonly atomicRenameVerified: boolean;
  readonly reasonCode?: string;
}

export interface StateDurabilityCapability {
  readonly verified: false;
  readonly reasonCode: string;
  readonly statePathProbe: StateDurabilityProbeResult;
}

export interface ProbeStateDurabilityCapabilityOptions {
  readonly stateRoot: string;
  readonly hooks?: DurabilitySyncHooks;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
}

const unverifiedReasonCode = "production_durability_unverified";

export function probeStateDurabilityCapability(options: ProbeStateDurabilityCapabilityOptions): StateDurabilityCapability {
  const stateRoot = path.resolve(options.stateRoot);
  const hooks = options.hooks ?? {};
  let fileSyncVerified = false;
  let directorySyncVerified = false;
  let atomicRenameVerified = false;
  const probeDirectory = path.join(stateRoot, ".nexora-durability-probe");
  const tempPath = path.join(probeDirectory, `probe-${process.pid}-${Date.now()}.tmp`);
  const finalPath = path.join(probeDirectory, `probe-${process.pid}-${Date.now()}.done`);

  try {
    ensureStateDirectory(stateRoot, options.stateDirectoryHooks);
    mkdirSync(probeDirectory, { recursive: true, mode: 0o700 });
    if (supportsDirectorySync(hooks.platform)) {
      syncDirectoryStrict(stateRoot, hooks);
      directorySyncVerified = true;
    }
    writeFileSync(tempPath, "probe\n", { mode: 0o600 });
    syncFileStrict(tempPath, hooks);
    fileSyncVerified = true;
    renameStrict(tempPath, finalPath, hooks);
    atomicRenameVerified = true;
    syncDirectoryStrict(probeDirectory, hooks);
    rmSync(finalPath, { force: true });
    return capability(stateRoot, {
      primitiveProbeVerified: true,
      fileSyncVerified,
      directorySyncVerified,
      atomicRenameVerified,
    }, directorySyncVerified ? unverifiedReasonCode : "state_directory_sync_unverified");
  } catch (error) {
    rmSync(tempPath, { force: true });
    rmSync(finalPath, { force: true });
    const reasonCode = reasonCodeFor(error, { fileSyncVerified, directorySyncVerified, atomicRenameVerified });
    return capability(stateRoot, {
      primitiveProbeVerified: false,
      fileSyncVerified,
      directorySyncVerified,
      atomicRenameVerified,
    }, reasonCode);
  }
}

function capability(
  stateRoot: string,
  result: Omit<StateDurabilityProbeResult, "stateRoot" | "reasonCode">,
  reasonCode: string,
): StateDurabilityCapability {
  return {
    verified: false,
    reasonCode,
    statePathProbe: {
      stateRoot,
      ...result,
      reasonCode,
    },
  };
}

function reasonCodeFor(
  error: unknown,
  state: { readonly fileSyncVerified: boolean; readonly directorySyncVerified: boolean; readonly atomicRenameVerified: boolean },
): string {
  if (!state.directorySyncVerified) {
    return "state_directory_sync_unverified";
  }
  if (!state.fileSyncVerified) {
    return "state_file_sync_unverified";
  }
  if (!state.atomicRenameVerified) {
    return "state_atomic_rename_unverified";
  }
  return error instanceof Error ? "state_durability_probe_failed" : "state_durability_probe_failed";
}
