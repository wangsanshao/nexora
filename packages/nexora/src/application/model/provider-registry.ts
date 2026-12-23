/**
 * Provider registry: the configuration-driven mapping from a provider name and
 * model id to everything a transport needs (ADR-0045).
 *
 * Pure data plus resolution. No filesystem, no network, no SDK: the registry is
 * safe to call during configuration validation, and a transport is only built
 * once a target has been resolved.
 */
import type { ModelCapabilities } from "../../domain/step-snapshot.js";

export const providerKinds = Object.freeze(["openai-responses", "openai-chat", "anthropic-messages"] as const);
export type ProviderKind = (typeof providerKinds)[number];

export interface ProviderCredentialConfig {
  /** Environment variable that carries the key; defaults to `<NAME>_API_KEY`. */
  readonly env?: string;
  /** Keychain entry key; defaults to `nexora:<name>`. */
  readonly keychain?: string;
}

export interface ProviderModelDescriptor {
  readonly id: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly capabilities?: Partial<ModelCapabilities>;
}

/**
 * Active web-search API backends. `wsa` is a reserved id for a follow-up
 * adapter; the runtime fails closed for an id that has no registered factory.
 */
export const webSearchBackendIds = Object.freeze(["deepseek", "kimi", "glm", "stepfun", "wsa"] as const);
export type WebSearchBackendId = (typeof webSearchBackendIds)[number];

/** GLM web-search engines; `search_std` is the cheapest default. */
export const glmSearchEngines = Object.freeze([
  "search_std",
  "search_pro",
  "search_pro_sogou",
  "search_pro_quark",
] as const);
export type GlmSearchEngine = (typeof glmSearchEngines)[number];

/** StepFun search categories; omitted means all categories. */
export const stepfunSearchCategories = Object.freeze([
  "programming",
  "research",
  "gov",
  "business",
] as const);
export type StepFunSearchCategory = (typeof stepfunSearchCategories)[number];

/** Server-side hosted tool offered by the provider's own protocol. */
export interface ProviderHostedWebSearchConfig {
  readonly mode: "hosted";
}

/** Active API backend nexora calls itself. */
export interface ProviderActiveWebSearchConfig {
  readonly mode: "active";
  readonly backend: WebSearchBackendId;
  /** Optional endpoint override; validated with the provider baseUrl rules. */
  readonly baseUrl?: string;
  /** GLM search engine selection; defaults to `search_std` at the backend. */
  readonly searchEngine?: GlmSearchEngine;
  /** StepFun search category; other backends ignore it. Omitted means all. */
  readonly category?: StepFunSearchCategory;
}

export type ProviderWebSearchConfig = ProviderHostedWebSearchConfig | ProviderActiveWebSearchConfig;

export interface ProviderEntry {
  readonly kind: ProviderKind;
  /** http is only allowed for loopback, mirroring the MCP endpoint rule. */
  readonly baseUrl: string;
  readonly credential?: ProviderCredentialConfig;
  readonly models: readonly ProviderModelDescriptor[];
  readonly discovery?: { readonly enabled: boolean };
  /** Server-side hosted tools this provider's protocol offers (Phase 1: web_search only). */
  readonly webSearch?: ProviderWebSearchConfig;
}

export type ProviderRegistry = Readonly<Record<string, ProviderEntry>>;

export type ProviderRegistryErrorCode =
  | "provider_unknown"
  | "provider_kind_unavailable"
  | "provider_model_unknown";

export class ProviderRegistryError extends Error {
  readonly code: ProviderRegistryErrorCode;

  constructor(code: ProviderRegistryErrorCode) {
    super(`Provider registry rejected: ${code}`);
    this.name = "ProviderRegistryError";
    this.code = code;
  }
}

/**
 * Capability presets per transport. A model descriptor can only narrow these;
 * the transport cannot deliver more than its protocol supports.
 */
export const providerKindCapabilities: Readonly<Record<ProviderKind, ModelCapabilities>> = Object.freeze({
  "openai-responses": Object.freeze({
    toolCalls: true,
    parallelToolCalls: true,
    reasoningSummaries: true,
    providerOpaqueState: true,
    structuredOutput: true,
    imageInput: true,
  }),
  "openai-chat": Object.freeze({
    toolCalls: true,
    parallelToolCalls: true,
    // Chat completions sends no reasoning summaries, but thinking-mode vendors
    // stream a chain of thought that must be handed back with their tool calls.
    reasoningSummaries: false,
    providerOpaqueState: true,
    // The protocol can express both; whether a given vendor honours them is a
    // per-model fact the descriptor narrows.
    structuredOutput: true,
    imageInput: true,
  }),
  "anthropic-messages": Object.freeze({
    toolCalls: true,
    parallelToolCalls: true,
    reasoningSummaries: false,
    providerOpaqueState: true,
    structuredOutput: false,
    imageInput: true,
  }),
});

/** The registry used when a configuration names no providers at all. */
export const builtinProviders: ProviderRegistry = Object.freeze({
  openai: Object.freeze({
    kind: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    models: Object.freeze([]),
  }),
});

export const defaultContextWindowTokens = 128_000;
export const defaultMaxOutputTokens = 8_192;

export interface ResolvedProviderTarget {
  readonly provider: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly model: string;
  readonly capabilities: ModelCapabilities;
  readonly credential: { readonly env: string; readonly keychain: string };
  /** Declared by the model descriptor, otherwise the caller's budget applies. */
  readonly contextWindowTokens: number | null;
  readonly maxOutputTokens: number | null;
  readonly webSearch?: ProviderWebSearchConfig;
}

/**
 * Resolves the provider/model pair a Turn will use.
 *
 * A model that the provider does not list is still resolved with the kind's
 * default capabilities: model ids are open-ended, and a typo must surface as
 * the provider's own error instead of a configuration error that hides it.
 */
export function resolveProviderTarget(
  registry: ProviderRegistry,
  selection: { readonly provider: string; readonly model: string },
): ResolvedProviderTarget {
  const entry = registry[selection.provider];
  if (entry === undefined) throw new ProviderRegistryError("provider_unknown");
  const declared = entry.models.find((candidate) => candidate.id === selection.model);
  const preset = providerKindCapabilities[entry.kind];
  const capabilities: ModelCapabilities = Object.freeze({
    ...preset,
    ...narrowCapabilities(preset, declared?.capabilities),
  });
  const credential = {
    env: entry.credential?.env ?? `${selection.provider.toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}_API_KEY`,
    keychain: entry.credential?.keychain ?? `nexora:${selection.provider}`,
  };
  return Object.freeze({
    provider: selection.provider,
    kind: entry.kind,
    baseUrl: entry.baseUrl,
    model: selection.model,
    capabilities,
    credential: Object.freeze(credential),
    contextWindowTokens: declared?.contextWindowTokens ?? null,
    maxOutputTokens: declared?.maxOutputTokens ?? null,
    ...(entry.webSearch === undefined ? {} : { webSearch: entry.webSearch }),
  });
}

/**
 * Provider definitions as they may be printed: names, transport kinds, model
 * ids and credential *references*. Base URLs stay hidden because gateway paths
 * routinely carry tenant identifiers.
 */
export function summarizeProviderRegistry(registry: ProviderRegistry): readonly Record<string, unknown>[] {
  return Object.entries(registry).map(([name, entry]) => ({
    name,
    kind: entry.kind,
    models: entry.models.map((model) => model.id),
    credential: {
      ...(entry.credential?.env === undefined ? {} : { env: entry.credential.env }),
      ...(entry.credential?.keychain === undefined ? {} : { keychain: entry.credential.keychain }),
    },
    ...(entry.discovery === undefined ? {} : { discovery: entry.discovery }),
    ...(entry.webSearch === undefined ? {} : { webSearch: summarizeWebSearch(entry.webSearch) }),
  }));
}

/** Never prints base URLs, including an active backend's optional override. */
function summarizeWebSearch(config: ProviderWebSearchConfig): Record<string, unknown> {
  if (config.mode === "hosted") return { mode: "hosted" };
  return {
    mode: "active",
    backend: config.backend,
      ...(config.searchEngine === undefined ? {} : { searchEngine: config.searchEngine }),
    ...(config.category === undefined ? {} : { category: config.category }),
  };
}

/** A descriptor may disable a capability, never enable one the kind lacks. */
function narrowCapabilities(
  preset: ModelCapabilities,
  declared: Partial<ModelCapabilities> | undefined,
): Partial<ModelCapabilities> {
  if (declared === undefined) return {};
  const narrowed: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(declared)) {
    if (value === true && preset[key as keyof ModelCapabilities] !== true) {
      throw new ProviderRegistryError("provider_kind_unavailable");
    }
    narrowed[key] = value;
  }
  return narrowed as Partial<ModelCapabilities>;
}
