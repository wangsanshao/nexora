/**
 * Pure web-search routing (ADR-0058): decides whether a provider enables the
 * hosted server-side tool, an active backend, or nothing at all.
 *
 * Kept free of IO and adapter imports so it can be unit-tested and so adding a
 * vendor backend only touches the adapter registry, not this policy.
 */
import { credentialEnvName } from "../../ports/credential-provider.js";
import type {
  GlmSearchEngine,
  ProviderRegistry,
  ProviderWebSearchConfig,
  ResolvedProviderTarget,
  StepFunSearchCategory,
  WebSearchBackendId,
} from "../model/provider-registry.js";

export type WebSearchRouteUnavailableReason =
  | "no_web_search_config"
  | "hosted_requires_openai_responses";

export type WebSearchRoute =
  | {
    readonly kind: "active";
    readonly provider: string;
    readonly backend: WebSearchBackendId;
    readonly baseUrl?: string;
    readonly searchEngine?: GlmSearchEngine;
    readonly category?: StepFunSearchCategory;
    /** Environment variable holding this provider's credential. */
    readonly credentialEnv: string;
  }
  | { readonly kind: "hosted" }
  | { readonly kind: "unavailable"; readonly reason: WebSearchRouteUnavailableReason };

export interface WebSearchRouteInput {
  readonly provider: string;
  /** The provider's resolved target, when the runtime already resolved it. */
  readonly target?: Pick<ResolvedProviderTarget, "kind" | "credential" | "webSearch">;
  /** Configuration fallback when no resolved target is supplied. */
  readonly providers?: ProviderRegistry;
}

export function resolveWebSearchRoute(input: WebSearchRouteInput): WebSearchRoute {
  const entry = input.providers?.[input.provider];
  const webSearch: ProviderWebSearchConfig | undefined = input.target?.webSearch ?? entry?.webSearch;
  const kind = input.target?.kind ?? entry?.kind;
  const credentialEnv = input.target?.credential.env
    ?? entry?.credential?.env
    ?? credentialEnvName(input.provider);

  if (webSearch !== undefined) {
    if (webSearch.mode === "active") {
      return {
        kind: "active",
        provider: input.provider,
        backend: webSearch.backend,
        ...(webSearch.baseUrl === undefined ? {} : { baseUrl: webSearch.baseUrl }),
        ...(webSearch.searchEngine === undefined ? {} : { searchEngine: webSearch.searchEngine }),
        ...(webSearch.category === undefined ? {} : { category: webSearch.category }),
        credentialEnv,
      };
    }
    if (webSearch.mode === "hosted") {
      if (kind !== "openai-responses") return { kind: "unavailable", reason: "hosted_requires_openai_responses" };
      return { kind: "hosted" };
    }
  }

  // Backwards compatibility: a provider named `deepseek` without an explicit
  // webSearch block keeps using the active DeepSeek backend.
  if (input.provider === "deepseek") {
    return { kind: "active", provider: input.provider, backend: "deepseek", credentialEnv };
  }
  return { kind: "unavailable", reason: "no_web_search_config" };
}
