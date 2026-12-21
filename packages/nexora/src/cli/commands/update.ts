import { tmpdir } from "node:os";
import path from "node:path";

import type { UpdateInstallRunner } from "../../adapters/update/npm-install-runner.js";
import type { RegistryFetch } from "../../adapters/update/npm-registry-client.js";
import {
  checkForUpdate as defaultCheckForUpdate,
  runUpdate as defaultRunUpdate,
  type RunUpdateOptions,
  type RunUpdateResult,
  type UpdateCheckOptions,
  type UpdateCheckResult,
} from "../../application/update/update-service.js";
import type { CliIo, CliRunOptions } from "../types.js";

/**
 * Internal composition seam for offline tests of `update`: replace the core
 * functions outright, or supply core's fetch/installer seams so the real
 * orchestration runs without network or a real `npm` process.
 */
export interface UpdateCommandOverrides {
  readonly checkForUpdate?: (options: UpdateCheckOptions) => Promise<UpdateCheckResult>;
  readonly runUpdate?: (options: RunUpdateOptions) => Promise<RunUpdateResult>;
  readonly fetchImpl?: RegistryFetch;
  readonly installRunner?: UpdateInstallRunner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
}

type ParsedUpdateArgs =
  | { readonly ok: true; readonly check: boolean; readonly stateDir?: string }
  | { readonly ok: false; readonly error: string };

function parseUpdateArgs(args: readonly string[]): ParsedUpdateArgs {
  let check = false;
  let stateDir: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--check") {
      check = true;
    } else if (arg === "--state-dir") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: "--state-dir requires a valid path" };
      stateDir = path.resolve(value);
    } else {
      return { ok: false, error: "Unknown update option" };
    }
  }
  return { ok: true, check, ...(stateDir === undefined ? {} : { stateDir }) };
}

function describeReason(reason: string): string {
  if (reason.startsWith("http_")) return `the npm registry returned ${reason}`;
  switch (reason) {
    case "disabled":
      return "update checks are disabled (NEXORA_DISABLE_UPDATE_CHECK=1 or NO_UPDATE_NOTIFIER=1)";
    case "network_error":
      return "could not reach the npm registry (network_error)";
    case "timeout":
      return "the update request timed out (timeout)";
    case "invalid_current_version":
      return "the current version is not a valid semver version (invalid_current_version)";
    case "missing_dist_tags":
      return "the npm registry response is missing dist-tags (missing_dist_tags)";
    case "invalid_response":
      return "the npm registry returned an invalid response (invalid_response)";
    case "install_failed":
      return "npm install failed (install_failed)";
    case "spawn_error":
      return "could not start npm (spawn_error)";
    default:
      return reason;
  }
}

function reportCheckResult(result: UpdateCheckResult, io: CliIo): number {
  switch (result.status) {
    case "available":
      io.stdout.write(
        `Update available: ${result.currentVersion} -> ${result.latestVersion} (tag: ${result.tag})\n`,
      );
      io.stdout.write(`Install command: ${result.installCommand}\n`);
      return 0;
    case "up-to-date":
      io.stdout.write(
        result.latestVersion === undefined
          ? `Nexora is up to date (current: ${result.currentVersion}).\n`
          : `Nexora is up to date (current: ${result.currentVersion}, latest: ${result.latestVersion}).\n`,
      );
      return 0;
    case "disabled":
      io.stdout.write(
        "Update check is disabled (NEXORA_DISABLE_UPDATE_CHECK=1 or NO_UPDATE_NOTIFIER=1).\n",
      );
      return 0;
    case "error":
      io.stderr.write(`Update check failed: ${describeReason(result.reason)}\n`);
      return 1;
  }
}

function reportUpdateResult(result: RunUpdateResult, io: CliIo): number {
  switch (result.status) {
    case "updated":
      io.stdout.write(
        `Updated Nexora: ${result.currentVersion} -> ${result.latestVersion} (tag: ${result.tag})\n`,
      );
      io.stdout.write(`Install command: ${result.installCommand}\n`);
      io.stdout.write("Restart nexora to use the new version.\n");
      return 0;
    case "up-to-date":
      io.stdout.write(
        result.latestVersion === undefined
          ? `Nexora is up to date (current: ${result.currentVersion}).\n`
          : `Nexora is up to date (current: ${result.currentVersion}, latest: ${result.latestVersion}).\n`,
      );
      return 0;
    case "error": {
      const exit = result.exitCode === undefined ? "" : ` [exit code ${result.exitCode}]`;
      io.stderr.write(`Update failed: ${describeReason(result.reason)}${exit}\n`);
      if (result.output !== undefined && result.output.length > 0) {
        io.stderr.write(`${result.output}\n`);
      }
      return 1;
    }
  }
}

/**
 * `nexora update [--check] [--state-dir <path>]`.
 *
 * `--check` forces a fresh registry lookup and only reports; `update` checks
 * and runs the global install through the core update service. Results are
 * readable text, never stacks; usage errors exit 2.
 */
export async function runUpdateCommand(
  args: readonly string[],
  io: CliIo,
  options: CliRunOptions,
  version: string,
): Promise<number> {
  const parsed = parseUpdateArgs(args);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const environment = options.update?.env ?? options.configuration?.environment ?? process.env;
  const envStateDir = environment.NEXORA_STATE_DIR;
  const stateRoot =
    parsed.stateDir
    ?? options.resolvedConfig?.config.stateDir
    ?? (envStateDir !== undefined && envStateDir.length > 0 ? envStateDir : undefined)
    ?? path.join(tmpdir(), "nexora-stage2-state");
  const overrides = options.update;
  const common = {
    currentVersion: version,
    stateDir: path.resolve(stateRoot),
    env: environment,
    // Explicit manual invocations skip the cached check so a stale cache
    // cannot report the wrong version.
    force: true,
    ...(overrides?.fetchImpl === undefined ? {} : { fetchImpl: overrides.fetchImpl }),
    ...(overrides?.now === undefined ? {} : { now: overrides.now }),
  };
  if (parsed.check) {
    const check = overrides?.checkForUpdate ?? defaultCheckForUpdate;
    try {
      return reportCheckResult(await check(common), io);
    } catch {
      io.stderr.write("Update check failed: unexpected error (unexpected_error)\n");
      return 1;
    }
  }
  const runUpdate = overrides?.runUpdate ?? defaultRunUpdate;
  const runOptions: RunUpdateOptions = {
    ...common,
    ...(overrides?.installRunner === undefined ? {} : { run: overrides.installRunner }),
  };
  try {
    return reportUpdateResult(await runUpdate(runOptions), io);
  } catch {
    io.stderr.write("Update failed: unexpected error (unexpected_error)\n");
    return 1;
  }
}
