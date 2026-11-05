import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import { createToolCallIntentV1 } from "../../domain/canonical-intent.js";
import type { JsonValue } from "../../domain/json-value.js";
import { samplingStepId, threadId, toolCallId, turnId } from "../../domain/model.js";
import { decidePolicy, type PermissionProfile, type PolicySideEffect } from "../../domain/policy.js";
import { defaultModelRetryPolicy } from "../agent/model-request-retry.js";
import { ConfigError, parseConfigPatch, type ConfigPatch, type EffectiveConfig } from "./schema.js";

export type ConfigLayer = "defaults" | "user" | "project" | "environment" | "cli" | "turn";

export interface ResolveConfigOptions {
  readonly defaults: EffectiveConfig;
  readonly user?: ConfigPatch;
  readonly project?: ConfigPatch;
  readonly environment?: ConfigPatch;
  readonly cli?: ConfigPatch;
  readonly turn?: ConfigPatch;
}

export interface ResolvedConfig {
  readonly config: EffectiveConfig;
  readonly origins: Readonly<Record<string, { readonly layer: ConfigLayer }>>;
  readonly revision: string;
}

export function createDefaultConfig(options: { readonly stateDir: string; readonly modelName?: string }): EffectiveConfig {
  return requireEffectiveConfig({
    provider: "scripted",
    stateDir: options.stateDir,
    modelName: options.modelName ?? "scripted-chat",
    modelParameters: {},
    retryPolicy: defaultModelRetryPolicy,
    contextBudget: { contextWindowTokens: 128_000, reserveOutputTokens: 8_192, compactAtRatio: 0.8 },
    permissionProfile: "untrusted",
    approvalMode: "on-risk",
  });
}

export function resolveConfig(options: ResolveConfigOptions): ResolvedConfig {
  let config = requireEffectiveConfig(options.defaults);
  const origins: Record<string, { layer: ConfigLayer }> = {};
  setOrigins(config, "defaults", origins);
  for (const layer of ["user", "project", "environment", "cli", "turn"] as const) {
    const value = options[layer];
    if (value === undefined) continue;
    const patch = parseConfigPatch(value);
    // MCP servers spawn processes or receive repository data, so they belong to
    // the user layer only: a repository must not start anything by being opened.
    if (layer === "project" && (patch.stateDir !== undefined || patch.provider !== undefined || patch.mcp !== undefined)) {
      throw new ConfigError("CONFIG_POLICY_VIOLATION");
    }
    if (layer === "turn" && Object.keys(patch).some((key) => key !== "modelParameters" && key !== "retryPolicy")) {
      throw new ConfigError("CONFIG_POLICY_VIOLATION");
    }
    const next = requireEffectiveConfig({
      ...config,
      ...patch,
      modelParameters: { ...config.modelParameters, ...patch.modelParameters },
      retryPolicy: { ...config.retryPolicy, ...patch.retryPolicy },
      contextBudget: { ...config.contextBudget, ...patch.contextBudget },
    });
    if (layer === "project") assertProjectPolicy(config, next);
    config = next;
    setOrigins(patch, layer, origins);
  }
  return freeze({ config, origins, revision: hashCanonicalJson(config as unknown as JsonValue) });
}

function requireEffectiveConfig(value: unknown): EffectiveConfig {
  const patch = parseConfigPatch(value);
  if (patch.provider === undefined || patch.stateDir === undefined || patch.modelName === undefined || patch.modelParameters === undefined
    || patch.permissionProfile === undefined || patch.approvalMode === undefined
    || patch.retryPolicy?.maxAttempts === undefined || patch.retryPolicy.baseDelayMs === undefined
    || patch.retryPolicy.maxDelayMs === undefined || patch.retryPolicy.jitterRatio === undefined
    || patch.contextBudget?.contextWindowTokens === undefined || patch.contextBudget.reserveOutputTokens === undefined
    || patch.contextBudget.compactAtRatio === undefined) {
    throw new ConfigError();
  }
  return patch as EffectiveConfig;
}

const profileRank: Record<PermissionProfile, number> = { untrusted: 0, "workspace-write": 1, "dangerous-host-access": 2 };
const outcomeRank = { deny: 0, needs_approval: 1, allow: 2 } as const;

// Compare the real policy outcomes: "never" denies side effects instead of auto-approving them.
function assertProjectPolicy(baseline: EffectiveConfig, project: EffectiveConfig): void {
  if (profileRank[project.permissionProfile] > profileRank[baseline.permissionProfile]) {
    throw new ConfigError("CONFIG_POLICY_VIOLATION");
  }
  const policyRevision = "config-policy-comparison";
  const tool = { name: "config-policy-comparison", revision: "1" };
  const intent = createToolCallIntentV1({
    call: {
      threadId: threadId("config"), turnId: turnId("config"), stepId: samplingStepId("config"),
      callId: toolCallId("config"), callIndex: 0,
    },
    tool,
    argumentsHash: hashCanonicalJson({}),
    arguments: {},
    snapshot: { toolCatalogRevision: "config", visibleSpecsHash: hashCanonicalJson([]) },
    environment: { cwd: "/", workspaceRoots: [], platform: "config" },
    policyRevision,
  });
  for (const sideEffect of ["none", "read", "write", "process", "network"] satisfies PolicySideEffect[]) {
    const input = { intent, tool: { ...tool, sideEffect } };
    const before = decidePolicy({ ...baseline, policyRevision }, input).outcome;
    const after = decidePolicy({ ...project, policyRevision }, input).outcome;
    if (outcomeRank[after] > outcomeRank[before]) throw new ConfigError("CONFIG_POLICY_VIOLATION");
  }
}

function setOrigins(patch: ConfigPatch, layer: ConfigLayer, origins: Record<string, { layer: ConfigLayer }>): void {
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value === "object" && value !== null) {
      for (const leaf of Object.keys(value)) origins[`${key}.${leaf}`] = { layer };
    } else {
      origins[key] = { layer };
    }
  }
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
