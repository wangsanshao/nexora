import { mkdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isLocalFilesystem, type CrashInjectionEvidence, type DurabilityCapability } from "../../domain/durability.js";

import { type DurabilitySyncHooks, renameStrict, syncDirectoryStrict, syncFileStrict } from "./durability-sync.js";
import { osCrashEvidenceFor } from "./os-crash-evidence.js";
import { ensureStateDirectory, type StateDirectoryPlatformHooks } from "./state-directory.js";

export interface StateDurabilityProbeResult {
  readonly stateRoot: string;
  readonly primitiveProbeVerified: boolean;
  readonly fileSyncVerified: boolean;
  readonly directorySyncVerified: boolean;
  readonly atomicRenameVerified: boolean;
  readonly reasonCode?: string;
  /**
   * Present when the primitives passed on a local whitelisted filesystem:
   * the matched os-crash evidence, or `null` when the combination stays at
   * `process-crash` because no crash-injection evidence has been recorded.
   */
  readonly osCrashEvidence?: CrashInjectionEvidence | null;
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
  const platform = options.platform ?? process.platform;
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
    return capability(stateRoot, {
      primitiveProbeVerified: true,
      fileSyncVerified,
      directorySyncVerified,
      atomicRenameVerified,
    }, { platform, filesystemType: filesystemType(stateRoot, options.readFilesystemType) });
  } catch (error) {
    rmSync(tempPath, { force: true });
    rmSync(finalPath, { force: true });
    const reasonCode = reasonCodeFor(error, { fileSyncVerified, directorySyncVerified, atomicRenameVerified });
    return capability(stateRoot, {
      primitiveProbeVerified: false,
      fileSyncVerified,
      directorySyncVerified,
      atomicRenameVerified,
    }, { reasonCode });
  }
}

interface CapabilityDecision {
  /** Set when the primitive probe threw; the tier is `none`. */
  readonly reasonCode?: string;
  /** Set when the primitive probe passed. */
  readonly platform?: NodeJS.Platform;
  readonly filesystemType?: number | null;
}

function capability(
  stateRoot: string,
  result: Omit<StateDurabilityProbeResult, "stateRoot" | "reasonCode" | "osCrashEvidence">,
  decision: CapabilityDecision,
): StateDurabilityCapability {
  if (decision.reasonCode !== undefined) {
    return {
      tier: "none",
      reasonCode: decision.reasonCode,
      statePathProbe: { stateRoot, ...result, reasonCode: decision.reasonCode },
    };
  }
  const platform = decision.platform!;
  const filesystemType = decision.filesystemType ?? null;
  if (!isLocalFilesystem(platform, filesystemType)) {
    return {
      tier: "none",
      reasonCode: nonLocalReasonCode,
      statePathProbe: { stateRoot, ...result, reasonCode: nonLocalReasonCode },
    };
  }
  // Primitives passed on a local filesystem. Whether this is os-crash or only
  // process-crash is decided by the crash-injection evidence matrix, never by
  // the probe alone: SIGKILL-style probes cannot prove power-loss safety.
  const evidence = osCrashEvidenceFor(platform, filesystemType);
  if (evidence !== null) {
    return {
      tier: "os-crash",
      reasonCode: null,
      statePathProbe: { stateRoot, ...result, osCrashEvidence: evidence },
    };
  }
  return {
    tier: "process-crash",
    reasonCode: null,
    statePathProbe: { stateRoot, ...result, osCrashEvidence: null },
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
