import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import {
  fetchRegistryMetadata,
  NEXORA_PACKAGE_NAME,
  type RegistryFetch,
  type RegistryMetadata,
} from "../../adapters/update/npm-registry-client.js";
import {
  defaultNpmInstallRunner,
  DEFAULT_UPDATE_INSTALL_TIMEOUT_MS,
  type UpdateInstallRunner,
} from "../../adapters/update/npm-install-runner.js";
import { compareSemver, isPrereleaseVersion, parseSemver } from "./semver.js";

export { compareSemver, isNewerVersion, parseSemver } from "./semver.js";
export { NEXORA_PACKAGE_NAME, NPM_REGISTRY_DOCUMENT_URL } from "../../adapters/update/npm-registry-client.js";
export type { RegistryFetch } from "../../adapters/update/npm-registry-client.js";

export const UPDATE_CHECK_CACHE_FILE = "update-check.json";
export const UPDATE_CHECK_CACHE_VERSION = 1 as const;
export const UPDATE_CHECK_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 1_500;
const maxCacheFileBytes = 16 * 1024;

export type UpdateTag = "beta" | "latest";

export interface UpdateCheckOptions {
  readonly currentVersion: string;
  /** Where `update-check.json` lives; without it no cache is read or written. */
  readonly stateDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly force?: boolean;
  readonly enabled?: boolean;
  readonly fetchImpl?: RegistryFetch;
  readonly now?: () => number;
}

export type UpdateCheckResult =
  | {
    readonly status: "available";
    readonly currentVersion: string;
    readonly latestVersion: string;
    readonly tag: UpdateTag;
    readonly installCommand: string;
  }
  | {
    readonly status: "up-to-date";
    readonly currentVersion: string;
    readonly latestVersion?: string;
  }
  | { readonly status: "error"; readonly currentVersion: string; readonly reason: string }
  | { readonly status: "disabled" };

export interface UpdateCheckCacheEntry {
  readonly version: typeof UPDATE_CHECK_CACHE_VERSION;
  readonly checkedAt: number;
  readonly latestVersion: string;
  readonly tag: UpdateTag;
}

export interface RunUpdateOptions extends UpdateCheckOptions {
  readonly installTimeoutMs?: number;
  readonly run?: UpdateInstallRunner;
}

export type RunUpdateResult =
  | {
    readonly status: "updated";
    readonly currentVersion: string;
    readonly latestVersion: string;
    readonly tag: UpdateTag;
    readonly installCommand: string;
    readonly exitCode: number;
    readonly output: string;
  }
  | {
    readonly status: "up-to-date";
    readonly currentVersion: string;
    readonly latestVersion?: string;
  }
  | {
    readonly status: "error";
    readonly currentVersion: string;
    readonly reason: string;
    readonly exitCode?: number;
    readonly output?: string;
  };

export function buildInstallCommand(tag: UpdateTag): string {
  return `npm install -g ${NEXORA_PACKAGE_NAME}@${tag}`;
}

function isDisabledByEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  return env["NEXORA_DISABLE_UPDATE_CHECK"] === "1" || env["NO_UPDATE_NOTIFIER"] === "1";
}

function cacheFilePath(stateDir: string): string {
  return path.join(stateDir, UPDATE_CHECK_CACHE_FILE);
}

function isValidTag(value: unknown): value is UpdateTag {
  return value === "beta" || value === "latest";
}

function isValidVersion(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    parseSemver(value);
    return true;
  } catch {
    return false;
  }
}

function readCache(stateDir: string, now: number): UpdateCheckCacheEntry | undefined {
  try {
    const filePath = cacheFilePath(stateDir);
    if (statSync(filePath).size > maxCacheFileBytes) return undefined;
    const text = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record["version"] !== UPDATE_CHECK_CACHE_VERSION) return undefined;
    const checkedAt = record["checkedAt"];
    const latestVersion = record["latestVersion"];
    const tag = record["tag"];
    if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt)) return undefined;
    if (!isValidVersion(latestVersion) || !isValidTag(tag)) return undefined;
    const age = now - checkedAt;
    if (age < 0 || age >= UPDATE_CHECK_CACHE_TTL_MS) return undefined;
    return { version: UPDATE_CHECK_CACHE_VERSION, checkedAt, latestVersion, tag };
  } catch {
    return undefined;
  }
}

/** Atomic 0600 write: private temp file in the same directory, fsync, rename. Never throws. */
function writeCache(stateDir: string, entry: UpdateCheckCacheEntry): void {
  const directory = path.resolve(stateDir);
  const filePath = cacheFilePath(directory);
  const temporary = path.join(
    directory,
    `.${UPDATE_CHECK_CACHE_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const data = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
    fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    let written = 0;
    while (written < data.length) {
      const count = writeSync(fd, data, written, data.length - written);
      if (count <= 0) throw new Error("short write");
      written += count;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, filePath);
  } catch {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      /* temp file may not exist */
    }
  }
}

type TargetSelection =
  | { readonly ok: true; readonly tag: UpdateTag; readonly latestVersion: string }
  | { readonly ok: false; readonly reason: string };

function selectTarget(metadata: RegistryMetadata, currentVersion: string): TargetSelection {
  const distTags = metadata.distTags;
  let tag: UpdateTag;
  let version: string | undefined;
  if (isPrereleaseVersion(currentVersion)) {
    if (distTags["beta"] !== undefined) {
      tag = "beta";
      version = distTags["beta"];
    } else if (distTags["latest"] !== undefined) {
      tag = "latest";
      version = distTags["latest"];
    } else {
      return { ok: false, reason: "missing_dist_tags" };
    }
  } else {
    if (distTags["latest"] === undefined) return { ok: false, reason: "missing_dist_tags" };
    tag = "latest";
    version = distTags["latest"];
  }
  if (!isValidVersion(version)) return { ok: false, reason: "invalid_response" };
  if (!Object.hasOwn(metadata.versions, version)) return { ok: false, reason: "invalid_response" };
  return { ok: true, tag, latestVersion: version };
}

function resultForTarget(currentVersion: string, latestVersion: string, tag: UpdateTag): UpdateCheckResult {
  if (compareSemver(latestVersion, currentVersion) > 0) {
    return {
      status: "available",
      currentVersion,
      latestVersion,
      tag,
      installCommand: buildInstallCommand(tag),
    };
  }
  return { status: "up-to-date", currentVersion, latestVersion };
}

/**
 * Checks the npm registry for a newer release. Never throws: every failure is
 * returned as `{ status: "error", reason }`. Disabled by env flags or
 * `enabled: false` without touching the network.
 */
export async function checkForUpdate(options: UpdateCheckOptions): Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion;
  const env = options.env ?? process.env;
  if (options.enabled === false || isDisabledByEnv(env)) return { status: "disabled" };
  if (!isValidVersion(currentVersion)) {
    return { status: "error", currentVersion, reason: "invalid_current_version" };
  }
  const now = (options.now ?? Date.now)();
  if (options.force !== true && options.stateDir !== undefined) {
    const cached = readCache(options.stateDir, now);
    if (cached !== undefined) return resultForTarget(currentVersion, cached.latestVersion, cached.tag);
  }
  const fetched = await fetchRegistryMetadata({
    timeoutMs: options.timeoutMs ?? DEFAULT_UPDATE_CHECK_TIMEOUT_MS,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  if (!fetched.ok) return { status: "error", currentVersion, reason: fetched.reason };
  const selection = selectTarget(fetched.metadata, currentVersion);
  if (!selection.ok) return { status: "error", currentVersion, reason: selection.reason };
  if (options.stateDir !== undefined) {
    writeCache(options.stateDir, {
      version: UPDATE_CHECK_CACHE_VERSION,
      checkedAt: now,
      latestVersion: selection.latestVersion,
      tag: selection.tag,
    });
  }
  return resultForTarget(currentVersion, selection.latestVersion, selection.tag);
}

function summarizeOutput(stdout: string, stderr: string): string {
  const text = stderr.trim().length > 0 ? stderr.trim() : stdout.trim();
  return text.length > 2_000 ? `…${text.slice(text.length - 2_000)}` : text;
}

/**
 * Runs the global reinstall when a newer version exists. Installation goes
 * through the injected runner (`npm install -g`, shell:false by default) and
 * never invokes sudo or edits npm configuration.
 */
export async function runUpdate(options: RunUpdateOptions): Promise<RunUpdateResult> {
  const currentVersion = options.currentVersion;
  const check = await checkForUpdate(options);
  if (check.status === "up-to-date") {
    return {
      status: "up-to-date",
      currentVersion,
      ...(check.latestVersion === undefined ? {} : { latestVersion: check.latestVersion }),
    };
  }
  if (check.status === "error" || check.status === "disabled") {
    return {
      status: "error",
      currentVersion,
      reason: check.status === "disabled" ? "disabled" : check.reason,
    };
  }
  const run = options.run ?? defaultNpmInstallRunner;
  const timeoutMs = options.installTimeoutMs ?? DEFAULT_UPDATE_INSTALL_TIMEOUT_MS;
  let outcome;
  try {
    outcome = await run({
      command: "npm",
      args: ["install", "-g", `${NEXORA_PACKAGE_NAME}@${check.tag}`],
      timeoutMs,
    });
  } catch {
    return { status: "error", currentVersion, reason: "install_failed" };
  }
  const output = summarizeOutput(outcome.stdout, outcome.stderr);
  if (outcome.timedOut) {
    return {
      status: "error",
      currentVersion,
      reason: "timeout",
      ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
      ...(output.length === 0 ? {} : { output }),
    };
  }
  if (outcome.spawnError !== undefined) {
    return {
      status: "error",
      currentVersion,
      reason: "spawn_error",
      ...(output.length === 0 ? {} : { output }),
    };
  }
  if (outcome.exitCode !== 0) {
    return {
      status: "error",
      currentVersion,
      reason: "install_failed",
      ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
      ...(output.length === 0 ? {} : { output }),
    };
  }
  return {
    status: "updated",
    currentVersion,
    latestVersion: check.latestVersion,
    tag: check.tag,
    installCommand: check.installCommand,
    exitCode: 0,
    output,
  };
}

export const installUpdate = runUpdate;
