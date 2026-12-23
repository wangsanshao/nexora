import type { CredentialProvider } from "../../ports/credential-provider.js";
import type { WebSearchBackend } from "../../ports/web-search.js";
import type {
  GlmSearchEngine,
  StepFunSearchCategory,
  WebSearchBackendId,
} from "../../application/model/provider-registry.js";
import { DeepSeekWebSearchBackend } from "./deepseek-web-search.js";
import { KimiWebSearchBackend } from "./kimi-web-search.js";
import { GlmWebSearchBackend } from "./glm-web-search.js";
import { StepfunWebSearchBackend } from "./stepfun-web-search.js";

/**
 * Registration point for active web-search backend adapters.
 *
 * A follow-up vendor task adds its adapter and registers its factory here; the
 * provider runtime stays vendor-agnostic. An id listed in configuration but
 * absent from the registry fails closed instead of falling back to DeepSeek.
 */
export interface WebSearchBackendFactoryContext {
  readonly credentialProvider: CredentialProvider;
  readonly credentialRef: string;
  readonly credentialEnv: string;
  readonly baseUrl?: string;
  /** Optional GLM engine override; other backends ignore it. */
  readonly searchEngine?: GlmSearchEngine;
  /** Optional StepFun search category; other backends ignore it. */
  readonly category?: StepFunSearchCategory;
}

export type WebSearchBackendFactory = (context: WebSearchBackendFactoryContext) => WebSearchBackend;

export type WebSearchBackendFactoryRegistry = Readonly<Partial<Record<WebSearchBackendId, WebSearchBackendFactory>>>;

export const webSearchBackendFactories: WebSearchBackendFactoryRegistry = Object.freeze({
  deepseek: (context) => new DeepSeekWebSearchBackend({
    credentialProvider: context.credentialProvider,
    credentialRef: context.credentialRef,
    ...(context.baseUrl === undefined ? {} : { baseUrl: context.baseUrl }),
  }),
  kimi: (context) => new KimiWebSearchBackend({
    credentialProvider: context.credentialProvider,
    credentialRef: context.credentialRef,
    ...(context.baseUrl === undefined ? {} : { baseUrl: context.baseUrl }),
  }),
  glm: (context) => new GlmWebSearchBackend({
    credentialProvider: context.credentialProvider,
    credentialRef: context.credentialRef,
    ...(context.baseUrl === undefined ? {} : { baseUrl: context.baseUrl }),
    ...(context.searchEngine === undefined ? {} : { searchEngine: context.searchEngine }),
  }),
  stepfun: (context) => new StepfunWebSearchBackend({
    credentialProvider: context.credentialProvider,
    credentialRef: context.credentialRef,
    ...(context.baseUrl === undefined ? {} : { baseUrl: context.baseUrl }),
    ...(context.category === undefined ? {} : { category: context.category }),
  }),
});

export function createWebSearchBackend(
  backend: WebSearchBackendId,
  context: WebSearchBackendFactoryContext,
  factories: WebSearchBackendFactoryRegistry = webSearchBackendFactories,
): WebSearchBackend | undefined {
  const factory = factories[backend];
  return factory?.(context);
}
