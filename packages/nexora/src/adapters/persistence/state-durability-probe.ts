import { mkdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isLocalFilesystem, type DurabilityCapability } from "../../domain/durability.js";

import { type DurabilitySyncHooks, renameStrict, syncDirectoryStrict, syncFileStrict } from "./durability-sync.js";
import { ensureStateDirectory, type StateDirectoryPlatformHooks } from "./state-directory.js";

export interface StateDurabilityProbeResult {
  readonly stateRoot: string;
  readonly primitiveProbeVerified: boolean;
  readonly fileSyncVerified: boolean;
  readonly directorySyncVerified: boolean;
  readonly atomicRenameVerified: boolean;
  readonly reasonCode?: string;
}

export interface StateDurabilityCapability extends DurabilityCapability {
  readonly statePathProbe: StateDurabilityProbeResult;
}

export interface ProbeStateDurabilityCapabilityOptions {
  readonly stateRoot: string;
  readonly hooks?: DurabilitySyncHooks;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
  /** Test seams: the mount type and platform decide whether the tier is local. */
  readonly readFilesystemType?: (stateRoot: string) => number | null;
  readonly platform?: NodeJS.Platform;
}

const unverifiedReasonCode = "production_durability_unverified";
const nonLocalReasonCode = "durability_local_filesystem_unverified";

function filesystemType(stateRoot: string, read: ProbeStateDurabilityCapabilityOptions["readFilesystemType"]): number | null {
  try {
    if (read !== undefined) return read(stateRoot);
    const stats = statfsSync(stateRoot);
    return typeof stats.type === "number" ? stats.type : null;
  } catch {
    return null;
  }
}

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
    syncDirectoryStrict(stateRoot, hooks);
    directorySyncVerified = true;
    writeFileSync(tempPath, "probe\n", { mode: 0o600 });
    syncFileStrict(tempPath, hooks);
    fileSyncVerified = true;
    renameStrict(tempPath, finalPath, hooks);
    atomicRenameVerified = true;
    syncDirectoryStrict(probeDirectory, hooks);
    rmSync(finalPath, { force: true });
    const local = isLocalFilesystem(
      options.platform ?? process.platform,
      filesystemType(stateRoot, options.readFilesystemType),
    );
    return capability(stateRoot, {
      primitiveProbeVerified: true,
      fileSyncVerified,
      directorySyncVerified,
      atomicRenameVerified,
    }, local ? null : nonLocalReasonCode);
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
  reasonCode: string | null,
): StateDurabilityCapability {
  return {
    // Primitive success plus a local filesystem is process-crash evidence, not
    // OS-crash evidence: no crash injection has been run for any combination.
    tier: reasonCode === null ? "process-crash" : "none",
    reasonCode,
    statePathProbe: {
      stateRoot,
      ...result,
      ...(reasonCode === null ? {} : { reasonCode }),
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
