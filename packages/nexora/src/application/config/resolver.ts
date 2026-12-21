import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import { createToolCallIntentV1 } from "../../domain/canonical-intent.js";
import type { JsonObject, JsonValue } from "../../domain/json-value.js";
import { samplingStepId, threadId, toolCallId, turnId } from "../../domain/model.js";
import { decidePolicy, type PermissionProfile, type PolicySideEffect } from "../../domain/policy.js";
import { defaultModelRetryPolicy } from "../agent/model-request-retry.js";
import { unsupportedModelParameters } from "../model/model-parameter-support.js";
import { builtinProviders, ProviderRegistryError, resolveProviderTarget } from "../model/provider-registry.js";
import { planConfigSteps, type SelectedProfile } from "./profiles.js";
import { ConfigError, mapPolicyAliases, parseConfigPatch, stripInvocationConsent, type ConfigPatch, type EffectiveConfig } from "./schema.js";

export type ConfigLayer = "defaults" | "user" | "project" | "environment" | "cli" | "turn";

export interface ResolveConfigOptions {
  readonly defaults: EffectiveConfig;
  readonly user?: ConfigPatch;
  readonly project?: ConfigPatch;
  readonly environment?: ConfigPatch;
  readonly cli?: ConfigPatch;
  readonly turn?: ConfigPatch;
  /**
   * Profile chosen outside any document (the CLI's `--profile` / `-c profile=...`).
   * Wins over a `profile` key in any layer. See ADR-0046.
   */
  readonly profileOverride?: string;
}

/** Where a value came from; `profile` is set when it came from `profiles.<name>` of that layer. */
export interface ConfigOrigin {
  readonly layer: ConfigLayer;
  readonly profile?: string;
}

export interface ResolvedConfig {
  readonly config: EffectiveConfig;
  readonly origins: Readonly<Record<string, ConfigOrigin>>;
  readonly revision: string;
  /** Present only when a profile was selected. */
  readonly profile?: SelectedProfile;
}

/**
 * Default upper bound on model-tool loop rounds per Turn. Far above what a
 * normal task needs, so the limit only ever trips on a genuinely runaway loop,
 * while still providing a bounded fallback. Callers that compose an
 * `AgentClient` without an explicit value use this same default.
 */
export const defaultMaxSamplingSteps = 100;

export function createDefaultConfig(options: { readonly stateDir: string; readonly modelName?: string }): EffectiveConfig {
  return requireEffectiveConfig({
    provider: "scripted",
    stateDir: options.stateDir,
    modelName: options.modelName ?? "scripted-chat",
    modelParameters: {},
    retryPolicy: defaultModelRetryPolicy,
    contextBudget: { contextWindowTokens: 128_000, reserveOutputTokens: 8_192, compactAtRatio: 0.8 },
    maxSamplingSteps: defaultMaxSamplingSteps,
    permissionProfile: "untrusted",
    approvalMode: "on-risk",
  });
}

export function resolveConfig(options: ResolveConfigOptions): ResolvedConfig {
  let config = requireEffectiveConfig(options.defaults);
  const origins: Record<string, ConfigOrigin> = {};
  // Each half of the selection is attributed separately: a layer that only
  // switches the provider must not look like it also chose the model id, or the
  // "explicit model required" rule would stop firing.
  let providerOrigin: ConfigOrigin | undefined;
  let modelNameOrigin: ConfigOrigin | undefined;
  setOrigins(config, { layer: "defaults" }, origins);
  const plan = planConfigSteps(options);
  for (const step of plan.steps) {
    const { layer, patch: raw } = step;
    // MCP servers spawn processes, provider endpoints decide where requests go,
    // and the project must not choose either by being opened. Network consent
    // is the same class: a project config can never grant it, trusted or not.
    if (layer === "project"
      && (raw.stateDir !== undefined || raw.provider !== undefined || raw.mcp !== undefined
        || raw.model !== undefined || raw.providers !== undefined || raw.model_provider !== undefined
        || raw.allowModelNetwork !== undefined || raw.allowMcpNetwork !== undefined
        || raw.allowWebSearch !== undefined
        || raw.network_access !== undefined
        // Which directories nexora reads for custom commands is the user's choice (ADR-0049).
        || raw.commands !== undefined
        // Billing tier (priority/flex) is an account-level choice, not a repository's.
        || raw.modelParameters?.service_tier !== undefined)) {
      throw new ConfigError("CONFIG_POLICY_VIOLATION");
    }
    // An unselected project profile only had to pass the project-layer rules above.
    if (step.validateOnly === true) continue;
    // A Turn may switch model; it may not redefine where that model lives, and
    // it never carries consent (a mid-conversation prompt is not a consenting
    // operator action).
    if (layer === "turn"
      && Object.keys(raw).some((key) => key !== "modelParameters" && key !== "retryPolicy" && key !== "model")) {
      throw new ConfigError("CONFIG_POLICY_VIOLATION");
    }
    // Fold Codex-style aliases first (so project/turn policy checks above see
    // the raw intent), then drop consent before it can enter the config.
    // `model_provider` is the one alias the fold can not finish: it needs the
    // model id from the layers below, so it is resolved here and never reaches
    // the effective config.
    const { model_provider: providerAlias, ...patch } = mapPolicyAliases(stripInvocationConsent(raw));
    // A layer that sets the legacy pair replaces the model wholesale; otherwise
    // a stale `model` from a lower layer would survive the projection.
    const currentModel = config.model ?? { provider: config.provider, id: config.modelName };
    // The legacy `provider` flag says *how* to reach a model (scripted or a real
    // endpoint), not which configured provider to use: `--provider openai` must
    // not rename a selection that already names `deepseek`.
    const legacyProvider = patch.provider === "scripted"
      ? "scripted"
      : patch.provider === "openai" && currentModel.provider === "scripted"
        ? "openai"
        : currentModel.provider;
    const mergedModel = patch.model ?? (
      patch.provider !== undefined || patch.modelName !== undefined || providerAlias !== undefined
        ? { provider: providerAlias ?? legacyProvider, id: patch.modelName ?? currentModel.id }
        : currentModel
    );
    const origin: ConfigOrigin = step.profile === undefined ? { layer } : { layer, profile: step.profile };
    if (patch.model !== undefined) {
      providerOrigin = origin;
      modelNameOrigin = origin;
    } else {
      if (patch.provider !== undefined || providerAlias !== undefined) providerOrigin = origin;
      if (patch.modelName !== undefined) modelNameOrigin = origin;
    }
    const next = requireEffectiveConfig({
      ...config,
      ...patch,
      model: mergedModel,
      modelParameters: mergeModelParameters(config.modelParameters, patch.modelParameters),
      retryPolicy: { ...config.retryPolicy, ...patch.retryPolicy },
      contextBudget: mergeContextBudget(config.contextBudget, patch.contextBudget),
    });
    if (layer === "project") assertProjectPolicy(config, next);
    config = next;
    setOrigins(patch, origin, origins);
    // The threshold has one spelling at a time; the replaced one has no origin.
    if (patch.contextBudget?.compactAtTokens !== undefined) delete origins["contextBudget.compactAtRatio"];
    if (patch.contextBudget?.compactAtRatio !== undefined) delete origins["contextBudget.compactAtTokens"];
  }
  const normalized = normalizeModelSelection(config);
  assertModelParametersSupported(normalized);
  // `provider`/`modelName` are projections of `model`; keep each half's origin.
  if (providerOrigin !== undefined) origins.provider = providerOrigin;
  if (modelNameOrigin !== undefined) origins.modelName = modelNameOrigin;
  if (providerOrigin !== undefined) origins["model.provider"] = providerOrigin;
  if (modelNameOrigin !== undefined) origins["model.id"] = modelNameOrigin;
  return freeze({
    config: normalized,
    origins,
    revision: hashCanonicalJson(normalized as unknown as JsonValue),
    ...(plan.profile === undefined ? {} : { profile: plan.profile }),
  });
}

/**
 * `model` is the source of truth once present; `provider`/`modelName` stay as
 * the normalized projection every existing consumer already reads. A selection
 * whose provider has no implemented transport is kept verbatim so the runtime
 * reports `provider_kind_unavailable` instead of silently using OpenAI.
 */
function normalizeModelSelection(config: EffectiveConfig): EffectiveConfig {
  const selection = config.model ?? { provider: config.provider, id: config.modelName };
  const provider = selection.provider === "scripted" ? "scripted" : "openai";
  return { ...config, provider, modelName: selection.id, model: selection };
}

/**
 * `reasoning` and `text` are objects with independent leaves: a project that
 * sets `reasoning.summary` must not erase the user's `reasoning.effort`.
 */
function mergeModelParameters(
  base: EffectiveConfig["modelParameters"],
  patch: ConfigPatch["modelParameters"],
): EffectiveConfig["modelParameters"] {
  if (patch === undefined) return base;
  return {
    ...base,
    ...patch,
    ...(base.reasoning === undefined || patch.reasoning === undefined ? {} : { reasoning: { ...base.reasoning, ...patch.reasoning } }),
    ...(base.text === undefined || patch.text === undefined ? {} : { text: { ...base.text, ...patch.text } }),
  };
}

/**
 * A ratio and an absolute token count are alternative spellings of one
 * threshold. The layer that sets either replaces the other from below; a single
 * layer setting both is rejected at parse time, so no tie-break exists here.
 */
function mergeContextBudget(
  base: EffectiveConfig["contextBudget"],
  patch: ConfigPatch["contextBudget"],
): EffectiveConfig["contextBudget"] {
  if (patch === undefined) return base;
  const { compactAtRatio, compactAtTokens, ...rest } = { ...base, ...patch };
  const useTokens = patch.compactAtTokens !== undefined || (patch.compactAtRatio === undefined && compactAtTokens !== undefined);
  return { ...rest, ...(useTokens ? { compactAtTokens: compactAtTokens! } : { compactAtRatio: compactAtRatio! }) };
}

/**
 * Reasoning, verbosity and service tier exist only on the Responses wire. A
 * selection whose transport (or model capability) lacks them fails here rather
 * than sending a request that quietly ignores what the operator configured.
 * Selections the registry does not know are left to the runtime's own error.
 */
function assertModelParametersSupported(config: EffectiveConfig): void {
  const selection = config.model;
  if (selection === undefined || selection.provider === "scripted") return;
  let target: ReturnType<typeof resolveProviderTarget>;
  try {
    target = resolveProviderTarget(config.providers ?? builtinProviders, { provider: selection.provider, model: selection.id });
  } catch (error) {
    if (error instanceof ProviderRegistryError) return;
    throw error;
  }
  if (unsupportedModelParameters(target.kind, target.capabilities, config.modelParameters as unknown as JsonObject).length > 0) {
    throw new ConfigError();
  }
}

function requireEffectiveConfig(value: unknown): EffectiveConfig {
  const patch = parseConfigPatch(value);
  if (patch.provider === undefined || patch.stateDir === undefined || patch.modelName === undefined || patch.modelParameters === undefined
    || patch.permissionProfile === undefined || patch.approvalMode === undefined
    || patch.retryPolicy?.maxAttempts === undefined || patch.retryPolicy.baseDelayMs === undefined
    || patch.retryPolicy.maxDelayMs === undefined || patch.retryPolicy.jitterRatio === undefined
    || patch.contextBudget?.contextWindowTokens === undefined || patch.contextBudget.reserveOutputTokens === undefined
    || (patch.contextBudget.compactAtRatio === undefined && patch.contextBudget.compactAtTokens === undefined)
    || patch.maxSamplingSteps === undefined) {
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

function setOrigins(patch: ConfigPatch, origin: ConfigOrigin, origins: Record<string, ConfigOrigin>): void {
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value === "object" && value !== null) {
      for (const leaf of Object.keys(value)) origins[`${key}.${leaf}`] = origin;
    } else {
      origins[key] = origin;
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
