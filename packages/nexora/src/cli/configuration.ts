import path from "node:path";
import { tmpdir } from "node:os";

import { loadConfigFiles } from "../adapters/config/config-files.js";
import { createDefaultConfig, resolveConfig } from "../application/config/resolver.js";
import { isReportableUnsupportedKey } from "../application/config/codex-compat.js";
import { ConfigError, parseConfigPatch, type ConfigProvider } from "../application/config/schema.js";
import { buildConfigOverridePatch, mergeCliPatches } from "./config-overrides.js";

/**
 * Write tools need an explicit durability acknowledgement. The message keeps the
 * fixed error code as a prefix and appends a readable, actionable suffix (the
 * flag to add). The suffix is hard-coded fixed text: no path or user input,
 * matching the `model_http` "code + readable suffix" convention.
 */
const writeToolsDurabilityAcceptanceMessage = "openai_write_tools_require_durability_acceptance (write tools require --accept-process-crash-durability)";

export interface CliConfigurationOptions {
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export function readCliConfiguration(
  args: readonly string[],
  mode: "config" | "tui" | "app-server" | "exec",
  options: CliConfigurationOptions = {},
) {
  const environment = options.environment ?? process.env;
  const parsed = parseConfigurationArgs(args);
  const workspaceRoot = parsed.workspaceRoot ?? process.cwd();
  const files = loadConfigFiles({ workspaceRoot, ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}) });
  const fake = mode === "exec" && parsed.args.includes("--fake");
  const modelName = mode === "exec" ? "fake-exec-model" : "scripted-chat";
  const directory = mode === "tui" || mode === "app-server" ? `nexora-${mode}-state`
    : mode === "exec" && !fake ? "nexora-readonly-state" : "nexora-stage2-state";
  const defaults = createDefaultConfig({ stateDir: path.join(tmpdir(), directory), modelName });
  // Even an untrusted project's forbidden settings must not be hidden by a higher layer.
  resolveConfig({ defaults, ...(files.user ? { user: files.user } : {}), ...(files.project ? { project: files.project } : {}) });
  const envPatch = parseConfigPatch({
    ...(environment.NEXORA_STATE_DIR === undefined ? {} : { stateDir: environment.NEXORA_STATE_DIR }),
    ...(environment.NEXORA_MODEL === undefined ? {} : { modelName: environment.NEXORA_MODEL }),
    ...(environment.NEXORA_PROVIDER === undefined ? {} : { provider: environment.NEXORA_PROVIDER }),
  });
  if (fake && parsed.patch.provider === "openai") throw new Error("fake_provider_conflict");
  if (fake && parsed.patch.modelName !== undefined && parsed.patch.modelName !== "fake-exec-model") {
    throw new Error("fake_model_conflict");
  }
  // `--allow-apply-patch` implies workspace-write at the CLI layer; `--allow-node-exec`
  // implies dangerous-host-access (a structured `node_exec` process has no file
  // preimage, so it is gated behind the host-access tier plus on-risk approval).
  // An explicit `--sandbox` / `-c` choice that differs from the flag's implied
  // tier is a conflict, not a tie-break. Both flags together still resolve to
  // the higher dangerous-host-access.
  const allowApplyPatch = parsed.args.includes("--allow-apply-patch");
  const allowNodeExec = parsed.args.includes("--allow-node-exec");
  if (allowApplyPatch && parsed.patch.permissionProfile !== undefined && parsed.patch.permissionProfile !== "workspace-write") {
    throw new Error("allow_apply_patch_sandbox_conflict");
  }
  if (allowNodeExec && parsed.patch.permissionProfile !== undefined && parsed.patch.permissionProfile !== "dangerous-host-access") {
    throw new Error("allow_node_exec_sandbox_conflict");
  }
  const resolved = resolveConfig({
    defaults,
    ...(files.user ? { user: files.user } : {}),
    ...(files.trust === "trusted" && files.project ? { project: files.project } : {}),
    environment: envPatch,
    cli: {
      ...parsed.patch,
      ...(fake ? { provider: "scripted" as const, modelName: "fake-exec-model" } : {}),
      ...(allowNodeExec ? { permissionProfile: "dangerous-host-access" as const } : allowApplyPatch ? { permissionProfile: "workspace-write" as const } : {}),
    },
  });
  // Network consent is an invocation acknowledgement that only the user layer
  // may persist; a project config cannot grant it (the resolver rejects it).
  // The explicit `--mcp-config` file is never read for consent either.
  const user = files.user;
  if (user?.allowMcpNetwork !== undefined && user?.network_access !== undefined
    && user.allowMcpNetwork !== user.network_access) {
    throw new ConfigError();
  }
  return {
    ...resolved,
    files,
    workspaceRoot,
    args: parsed.args,
    allowModelNetwork: parsed.allowModelNetwork || user?.allowModelNetwork === true,
    durabilityAcceptance: parsed.durabilityAcceptance,
    metadataLossAcceptance: parsed.metadataLossAcceptance,
    dangerouslyBypassApprovals: parsed.dangerouslyBypassApprovals,
    ...(parsed.mcpConfigPath === undefined ? {} : { mcpConfigPath: parsed.mcpConfigPath }),
    allowMcpNetwork: parsed.allowMcpNetwork || user?.allowMcpNetwork === true || user?.network_access === true,
    // Web search consent follows the MCP network rule: only the user layer may
    // persist it; a project config cannot grant it (the resolver rejects it)
    // and the CLI flag is never persisted on its own (ADR-0058).
    allowWebSearch: parsed.allowWebSearch || user?.allowWebSearch === true,
  };
}

export function requireRunnableConfiguration(configuration: ReturnType<typeof readCliConfiguration>, mode: "tui" | "app-server" | "exec"): void {
  if (configuration.files.trust === "untrusted") throw new Error("project_config_untrusted");
  if (configuration.config.provider === "openai") {
    if (configuration.args.includes("--scripted-tool-call")) {
      throw new Error("openai_scripted_options_conflict");
    }
    // A write tool requires both the permission profile and an explicit
    // per-invocation acknowledgement of what the durability tier does not cover.
    if (configuration.args.includes("--allow-apply-patch") && !configuration.durabilityAcceptance) {
      throw new Error(writeToolsDurabilityAcceptanceMessage);
    }
    const model = configuration.config.modelName;
    if (configuration.origins.modelName?.layer === "defaults" || model.trim().length === 0
      || model === "fake-exec-model" || model === "scripted-chat") throw new Error("openai_model_required");
    if (!configuration.allowModelNetwork) throw new Error("model_network_not_allowed");
    return;
  }
  const model = mode === "exec" ? "fake-exec-model" : "scripted-chat";
  if (configuration.config.modelName !== model) throw new Error("configured_model_not_supported_by_scripted_surface");
}

export function parseConfigurationArgs(args: readonly string[]) {
  const remaining: string[] = [];
  const flagPatch: { provider?: ConfigProvider; stateDir?: string; modelName?: string; modelParameters?: { temperature?: number; max_output_tokens?: number }; retryPolicy?: { maxAttempts?: number }; contextBudget?: { contextWindowTokens?: number }; sandbox_mode?: string; approval_policy?: string; profile?: string } = {};
  const overrides: string[] = [];
  let workspaceRoot: string | undefined;
  let allowModelNetwork = false;
  let durabilityAcceptance = false;
  let metadataLossAcceptance = false;
  let mcpConfigPath: string | undefined;
  let allowMcpNetwork = false;
  let allowWebSearch = false;
  let dangerouslyBypassApprovals = false;
  const consumed = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--allow-model-network") {
      if (consumed.has(arg)) throw new ConfigError();
      consumed.add(arg);
      allowModelNetwork = true;
    } else if (arg === "--dangerously-bypass-approvals" || arg === "--dangerously-bypass-approvals-and-sandbox") {
      // Invocation consent only: auto-approve every tool call. The Codex full
      // name is accepted as an alias. Never persisted to configuration.
      if (dangerouslyBypassApprovals) throw new ConfigError();
      dangerouslyBypassApprovals = true;
    } else if (arg === "--accept-process-crash-durability") {
      // Not a config value: it is a per-invocation risk acknowledgement.
      if (consumed.has(arg)) throw new ConfigError();
      consumed.add(arg);
      durabilityAcceptance = true;
    } else if (arg === "--accept-metadata-loss") {
      if (consumed.has(arg)) throw new ConfigError();
      consumed.add(arg);
      metadataLossAcceptance = true;
    } else if (arg === "--allow-mcp-network") {
      if (consumed.has(arg)) throw new ConfigError();
      consumed.add(arg);
      allowMcpNetwork = true;
    } else if (arg === "--allow-web-search") {
      if (consumed.has(arg)) throw new ConfigError();
      consumed.add(arg);
      allowWebSearch = true;
    } else if (arg === "-c" || arg === "--config") {
      // Repeatable: the same key given twice keeps the last value.
      const value = args[++index];
      if (!value || value.includes("\0")) throw new ConfigError();
      overrides.push(value);
    } else if (arg === "--mcp-config") {
      const value = args[++index];
      if (!value || value.includes("\0") || consumed.has(arg)) throw new ConfigError();
      consumed.add(arg);
      mcpConfigPath = path.resolve(value);
    } else if (arg === "--workspace" || arg === "--state-dir" || arg === "--provider" || arg === "--model" || arg === "--sandbox" || arg === "--ask-for-approval" || arg === "--profile" || arg === "--temperature" || arg === "--max-output-tokens" || arg === "--retry-attempts" || arg === "--context-window-tokens") {
      const value = args[++index];
      if (!value || value.includes("\0") || consumed.has(arg)) throw new ConfigError();
      consumed.add(arg);
      if (arg === "--workspace") {
        workspaceRoot = path.resolve(value);
        remaining.push(arg, value);
      } else if (arg === "--state-dir") {
        flagPatch.stateDir = path.resolve(value);
        remaining.push(arg, value);
      } else if (arg === "--provider") {
        if (value !== "scripted" && value !== "openai") throw new ConfigError();
        flagPatch.provider = value;
      } else if (arg === "--model") flagPatch.modelName = value;
      else if (arg === "--sandbox") flagPatch.sandbox_mode = value;
      else if (arg === "--ask-for-approval") flagPatch.approval_policy = value;
      else if (arg === "--profile") flagPatch.profile = value;
      else {
        if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new ConfigError();
        const number = Number(value);
        if (arg === "--temperature") flagPatch.modelParameters = { ...flagPatch.modelParameters, temperature: number };
        if (arg === "--max-output-tokens") flagPatch.modelParameters = { ...flagPatch.modelParameters, max_output_tokens: number };
        if (arg === "--retry-attempts") flagPatch.retryPolicy = { maxAttempts: number };
        if (arg === "--context-window-tokens") flagPatch.contextBudget = { contextWindowTokens: number };
      }
    } else remaining.push(arg);
  }
  return {
    args: remaining,
    workspaceRoot,
    patch: mergeCliPatches(buildConfigOverridePatch(overrides), parseConfigPatch(flagPatch)),
    allowModelNetwork,
    durabilityAcceptance,
    metadataLossAcceptance,
    mcpConfigPath,
    allowMcpNetwork,
    allowWebSearch,
    dangerouslyBypassApprovals,
  };
}

export function configFailureMessage(error: unknown): string {
  if (error instanceof ConfigError) {
    // Only the key name from the closed Codex vocabulary may follow the code:
    // no value, path, or user-chosen text. `ConfigError` already drops any other key.
    if (error.code === "CONFIG_UNSUPPORTED_KEY") {
      return error.key !== undefined && isReportableUnsupportedKey(error.key)
        ? `CONFIG_UNSUPPORTED_KEY key=${error.key}` : "CONFIG_UNSUPPORTED_KEY";
    }
    return ["CONFIG_INVALID", "CONFIG_POLICY_VIOLATION", "CONFIG_JSONC_INVALID", "CONFIG_SCHEMA_UNSUPPORTED", "CONFIG_MIGRATION_MISSING"].includes(error.code)
      ? error.code : "configuration_unavailable";
  }
  if (error instanceof Error && [
    "project_config_untrusted", "configured_model_not_supported_by_scripted_surface",
    "model_network_not_allowed", "openai_model_required", "fake_provider_conflict",
    "fake_model_conflict", "openai_scripted_options_conflict", "cli_override_conflict", "allow_apply_patch_sandbox_conflict", "allow_node_exec_sandbox_conflict", "openai_write_tools_require_durability_acceptance",
  ].includes(error.message)) return error.message;
  // The durability-acceptance code also ships with a hard-coded readable suffix;
  // match the full fixed message so the suffix reaches stderr unchanged.
  if (error instanceof Error && error.message === writeToolsDurabilityAcceptanceMessage) return error.message;
  return "configuration_unavailable";
}

