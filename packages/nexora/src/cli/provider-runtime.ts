import { validateHeaderValue } from "node:http";
import { homedir } from "node:os";
import { SafeCredentialProvider } from "../adapters/credentials/safe-credential-provider.js";
import { KeychainCredentialSource } from "../adapters/credentials/keychain-credential-source.js";
import { HeuristicTokenEstimator } from "../adapters/model/heuristic-token-estimator.js";
import { OpenAiResponsesSdkClient } from "../adapters/model/openai-responses-sdk-client.js";
import {
  OpenAiChatModelProvider,
  OpenAiChatSdkClient,
  type OpenAiChatStreamClient,
} from "../adapters/model/openai-chat-model-provider.js";
import {
  AnthropicMessagesModelProvider,
  AnthropicMessagesSdkClient,
  type AnthropicMessagesStreamClient,
} from "../adapters/model/anthropic-messages-model-provider.js";
import { OpenAiResponsesModelProvider, type OpenAiResponsesStreamClient } from "../adapters/model/openai-responses-model-provider.js";
import { ExecaProcessExecBackend } from "../adapters/process/execa-process-exec-backend.js";
import { createNodeApplyPatchTool } from "../adapters/tools/node-apply-patch-tool.js";
import { createNodeListFilesTool } from "../adapters/tools/node-list-files-tool.js";
import { createNodeExecTool } from "../adapters/tools/node-exec-tool.js";
import { createNodeReadFileTool } from "../adapters/tools/node-read-file-tool.js";
import { createNodeReadUserContentTool } from "../adapters/tools/node-read-user-content-tool.js";
import { createNodeSearchTextTool } from "../adapters/tools/node-search-text-tool.js";
import { createWebSearchBackend, type WebSearchBackendFactoryRegistry } from "../adapters/web/search-backend-registry.js";
import { createWebSearchTool } from "../adapters/tools/web-search-tool.js";
import { createWebFetchTool } from "../adapters/tools/web-fetch-tool.js";
import { WebSearchBudget } from "../adapters/tools/web-search-common.js";
import type { ModelRetryPolicy } from "../application/agent/model-request-retry.js";
import type { ResolvedConfig } from "../application/config/resolver.js";
import type { ConfigContextBudget, ConfigModelSelection } from "../application/config/schema.js";
import {
  ProviderRegistryError,
  builtinProviders,
  resolveProviderTarget,
  type ResolvedProviderTarget,
} from "../application/model/provider-registry.js";
import { resolveWebSearchRoute } from "../application/web/web-search-route.js";
import { PolicyEngine } from "../application/tools/policy-engine.js";
import { ProductionSideEffectSafetyGate, type SideEffectSafetyGate } from "../application/tools/side-effect-safety-gate.js";
import type { DurabilityCapability } from "../domain/durability.js";
import { ToolRegistry } from "../application/tools/tool-registry.js";
import type { JsonObject } from "../domain/json-value.js";
import { CredentialProviderError, type CredentialFallback, type CredentialProvider } from "../ports/credential-provider.js";
import { ModelProviderError, type ModelProvider } from "../ports/model-provider.js";
import type { TokenEstimator } from "../ports/token-estimator.js";
import type { ToolDefinition } from "../application/tools/tool-registry.js";

export interface OpenAiResponsesClientOptions {
  readonly hostedWebSearch: boolean;
}

/** Internal composition seams; never populated from configuration or RPC input. */
export interface ProviderRuntimeOverrides {
  readonly credentialProvider?: CredentialProvider;
  /** Test seam for the OS credential store; production uses the macOS helper. */
  readonly credentialFallback?: CredentialFallback;
  readonly createOpenAiStreamClient?: (
    credentials: CredentialProvider,
    options: OpenAiResponsesClientOptions,
  ) => OpenAiResponsesStreamClient;
  readonly createOpenAiChatStreamClient?: (credentials: CredentialProvider) => OpenAiChatStreamClient;
  readonly createAnthropicMessagesStreamClient?: (credentials: CredentialProvider) => AnthropicMessagesStreamClient;
  /** Test/extension seam for active web-search backend factories. */
  readonly webSearchBackendFactories?: WebSearchBackendFactoryRegistry;
}

export interface ProviderRuntime {
  readonly provider: ModelProvider;
  readonly modelName: string;
  readonly tools: ToolRegistry;
  readonly toolPolicy: PolicyEngine;
  readonly policyRevision: string;
  readonly modelParameters: JsonObject;
  readonly retryPolicy: ModelRetryPolicy;
  readonly contextBudget: ConfigContextBudget & { readonly estimator: TokenEstimator };
  /** Present only when this invocation registered write tools. */
  readonly sideEffectSafetyGate?: (durability: DurabilityCapability) => SideEffectSafetyGate;
  /**
   * Builds a provider for a Turn that selects a different model. Present for
   * every runtime; a selection with no adapter rejects with a fixed code.
   */
  readonly resolveModelProvider: (selection: ConfigModelSelection) => Promise<ModelProvider>;
}

export async function createProviderRuntime(input: {
  readonly config: ResolvedConfig;
  readonly allowModelNetwork: boolean;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly scriptedProvider: () => ModelProvider;
  readonly signal: AbortSignal;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly overrides?: ProviderRuntimeOverrides;
  /** Registers write tools; the caller must also have accepted the durability tier. */
  readonly allowWriteTools?: boolean;
  /**
   * Forces the policy engine to `dangerous-host-access` / `on-risk` so the
   * profile never denies and every risky tool flows to the (auto-approve)
   * resolver. Set only when `--dangerously-bypass-approvals` was passed.
   */
  readonly dangerouslyBypassApprovals?: boolean;
  /**
   * Forces the policy engine to `dangerous-host-access` / `on-risk` WITHOUT
   * auto-approving, so every risky tool reaches the approval resolver. Used by
   * surfaces that toggle the approval layer at runtime (TUI Shift+Tab); the
   * profile itself is fixed at startup and never changes mid-session.
   */
  readonly forceDangerousPolicy?: boolean;
  /** Registers the structured `node_exec` process tool (opt-in; requires dangerous-host-access + on-risk approval). */
  readonly allowNodeExec?: boolean;
  /** Registers the web_search/web_fetch tools (opt-in; requires --allow-web-search or user config allowWebSearch). */
  readonly allowWebSearch?: boolean;
  /** Tools assembled outside the built-ins, such as MCP servers. */
  readonly extraTools?: readonly ToolDefinition[];
  /** User home directory for read_user_content; defaults to the process home. */
  readonly homeDirectory?: string;
}): Promise<ProviderRuntime> {
  assertNotAborted(input.signal);
  const effective = input.config.config;
  let provider: ModelProvider;
  let startupTarget: ResolvedProviderTarget | undefined;
  let hostedWebSearchActive = false;
  let resolveModelProvider: ProviderRuntime["resolveModelProvider"] = async (selection) => {
    if (selection.provider === "scripted") return input.scriptedProvider();
    throw protocolFailure("provider_kind_unavailable");
  };
  if (effective.provider === "openai") {
    if (!input.allowModelNetwork) throw protocolFailure("model_network_not_allowed");
    if (input.config.origins.modelName?.layer === "defaults"
      || typeof effective.modelName !== "string" || effective.modelName.length > 128 || effective.modelName.trim().length === 0
      || /[\u0000-\u001f\u007f-\u009f]/u.test(effective.modelName)
      || effective.modelName === "scripted-chat" || effective.modelName === "fake-exec-model") {
      throw protocolFailure("openai_model_required");
    }
    assertNotAborted(input.signal);
    const target = resolveTarget(effective.model?.provider ?? "openai", effective.modelName, effective.providers);
    startupTarget = target;
    const hostedWebSearchFor = (resolved: ResolvedProviderTarget): boolean =>
      input.allowWebSearch === true
      && resolveWebSearchRoute({ provider: resolved.provider, target: resolved }).kind === "hosted";
    hostedWebSearchActive = hostedWebSearchFor(target);
    const environment = input.environment ?? process.env;
    // Each provider owns its own environment variable and keychain item, so a
    // switch cannot silently reuse another provider's secret.
    const ref = target.provider;
    const envNames = { [ref]: target.credential.env };
    const source = input.overrides?.credentialProvider ?? new SafeCredentialProvider({
      env: environment,
      envNames,
      fallback: input.overrides?.credentialFallback ?? new KeychainCredentialSource({ env: environment }),
    });
    const credentials = new SafeCredentialProvider({
      env: {},
      envNames,
      injected: (signal) => source.resolve(ref, signal),
    });
    try {
      const status = source.status(ref);
      assertNotAborted(input.signal);
      if (status.status === "missing" || status.status === "invalid") throw new CredentialProviderError(status.status);
      // Validate before any client/storage composition, but never retain this secret.
      try {
        validateHeaderValue("authorization", `Bearer ${await credentials.resolve(ref, input.signal)}`);
      } catch (error) {
        if (error instanceof CredentialProviderError) throw error;
        throw new CredentialProviderError("invalid");
      }
      assertNotAborted(input.signal);
    } catch (error) {
      if (input.signal.aborted || (error instanceof CredentialProviderError && error.code === "aborted")) throw abortedFailure();
      const code = error instanceof CredentialProviderError ? error.code : "candidate_failure";
      throw protocolFailure(`credential_${code}`);
    }
    // Each provider owns its own environment variable and keychain entry, so a
    // model switch must build credentials bound to the target it actually
    // resolves; reusing the startup provider's credential would send one
    // provider's key to another provider's gateway.
    const credentialsFor = (resolved: ResolvedProviderTarget): SafeCredentialProvider => {
      const ref = resolved.provider;
      const envNames = { [ref]: resolved.credential.env };
      const source = input.overrides?.credentialProvider ?? new SafeCredentialProvider({
        env: environment,
        envNames,
        fallback: input.overrides?.credentialFallback ?? new KeychainCredentialSource({ env: environment }),
      });
      return new SafeCredentialProvider({
        env: {},
        envNames,
        injected: (signal) => source.resolve(ref, signal),
      });
    };
    const buildProvider = (resolved: ResolvedProviderTarget): ModelProvider => {
      const credentials = credentialsFor(resolved);
      if (resolved.kind === "openai-responses") {
        const hostedWebSearch = hostedWebSearchFor(resolved);
        const client = input.overrides?.createOpenAiStreamClient?.(credentials, { hostedWebSearch })
          ?? new OpenAiResponsesSdkClient({
            baseUrl: resolved.baseUrl,
            credentialProvider: credentials,
            hostedWebSearch,
          });
        return new OpenAiResponsesModelProvider({
          model: resolved.model,
          client,
          capabilities: resolved.capabilities,
        });
      }
      if (resolved.kind === "openai-chat") {
        const client = input.overrides?.createOpenAiChatStreamClient?.(credentials)
          ?? new OpenAiChatSdkClient({
            baseUrl: resolved.baseUrl,
            apiKey: () => credentials.resolve(resolved.provider, input.signal),
          });
        return new OpenAiChatModelProvider({
          id: resolved.provider,
          model: resolved.model,
          client,
          capabilities: resolved.capabilities,
        });
      }
      if (resolved.kind === "anthropic-messages") {
        const client = input.overrides?.createAnthropicMessagesStreamClient?.(credentials)
          ?? new AnthropicMessagesSdkClient({
            baseUrl: resolved.baseUrl,
            apiKey: () => credentials.resolve(resolved.provider, input.signal),
          });
        return new AnthropicMessagesModelProvider({
          id: resolved.provider,
          model: resolved.model,
          client,
          capabilities: resolved.capabilities,
        });
      }
      throw protocolFailure("provider_kind_unavailable");
    };
    resolveModelProvider = async (selection) => {
      assertNotAborted(input.signal);
      if (selection.provider === "scripted") return input.scriptedProvider();
      return buildProvider(resolveTarget(selection.provider, selection.id, effective.providers));
    };
    try {
      assertNotAborted(input.signal);
      provider = buildProvider(target);
    } catch (error) {
      // A registry rejection is a fixed code the operator can act on; only
      // truly unexpected construction failures collapse into one generic code.
      if (error instanceof ModelProviderError) throw error;
      assertNotAborted(input.signal);
      throw protocolFailure("provider_runtime_unavailable");
    }
  } else if (effective.provider === "scripted") {
    // Stateful exec previews need an independent provider for every client.
    provider = input.scriptedProvider();
  } else {
    throw protocolFailure("provider_runtime_unavailable");
  }
  assertNotAborted(input.signal);
  const tools = new ToolRegistry();
  tools.register(createNodeReadFileTool({ workspaceRoot: input.workspaceRoot, cwd: input.cwd }));
  tools.register(createNodeReadUserContentTool({ homeDirectory: input.homeDirectory ?? homedir() }));
  tools.register(createNodeListFilesTool({ workspaceRoot: input.workspaceRoot, cwd: input.cwd }));
  tools.register(createNodeSearchTextTool({ workspaceRoot: input.workspaceRoot, cwd: input.cwd }));
  const writeToolsEnabled = input.allowWriteTools === true;
  if (writeToolsEnabled) {
    tools.register(createNodeApplyPatchTool({ workspaceRoot: input.workspaceRoot, cwd: input.cwd }));
  }
  const processToolsEnabled = input.allowNodeExec === true;
  if (processToolsEnabled) {
    tools.register(createNodeExecTool({
      workspaceRoot: input.workspaceRoot,
      cwd: input.cwd,
      backend: new ExecaProcessExecBackend(),
    }));
  }
  if (input.allowWebSearch === true) {
    // ADR-0058: routing is provider-agnostic. Active backends come from the
    // provider's `webSearch` config (or the legacy `deepseek` default); the
    // hosted tool stays server-side in the Responses client. An unknown or
    // unimplemented backend fails closed rather than falling back to DeepSeek.
    const searchProvider = startupTarget?.provider ?? effective.model?.provider;
    const route = searchProvider === undefined
      ? { kind: "unavailable" as const, reason: "no_web_search_config" as const }
      : resolveWebSearchRoute({
        provider: searchProvider,
        ...(startupTarget !== undefined && startupTarget.provider === searchProvider ? { target: startupTarget } : {}),
        ...(effective.providers === undefined ? {} : { providers: effective.providers }),
      });
    if (route.kind === "active") {
      const environment = input.environment ?? process.env;
      const credentialProvider = new SafeCredentialProvider({
        env: environment,
        envNames: { [route.provider]: route.credentialEnv },
      });
      const backend = createWebSearchBackend(
        route.backend,
        {
          credentialProvider,
          credentialRef: route.provider,
          credentialEnv: route.credentialEnv,
          ...(route.baseUrl === undefined ? {} : { baseUrl: route.baseUrl }),
          ...(route.searchEngine === undefined ? {} : { searchEngine: route.searchEngine }),
          ...(route.category === undefined ? {} : { category: route.category }),
        },
        input.overrides?.webSearchBackendFactories,
      );
      if (backend === undefined) throw protocolFailure("web_search_backend_unavailable");
      const budget = new WebSearchBudget({ maxSearch: 5, maxFetch: 10 });
      tools.register(createWebSearchTool({ backend, budget }));
      // Only expose web_fetch when the backend can actually serve it.
      if (backend.capabilities.fetch === true && typeof backend.fetch === "function") {
        tools.register(createWebFetchTool({ backend, budget }));
      }
    } else if (!(route.kind === "hosted" && hostedWebSearchActive)) {
      // Hosted web_search is enabled per provider through `webSearch.mode:
      // "hosted"` and passed to the Responses client, so no local tools exist.
      throw protocolFailure("web_search_unavailable_for_provider");
    }
  }
  for (const tool of input.extraTools ?? []) tools.register(tool);
  assertNotAborted(input.signal);
  const dangerousPolicy = input.dangerouslyBypassApprovals === true || input.forceDangerousPolicy === true;
  return {
    provider,
    modelName: effective.modelName,
    tools,
    toolPolicy: new PolicyEngine({
      policyRevision: input.config.revision,
      permissionProfile: dangerousPolicy ? "dangerous-host-access" : effective.permissionProfile,
      approvalMode: dangerousPolicy ? "on-risk" : effective.approvalMode,
    }),
    policyRevision: input.config.revision,
    modelParameters: { ...effective.modelParameters },
    retryPolicy: effective.retryPolicy,
    contextBudget: { estimator: new HeuristicTokenEstimator(), ...effective.contextBudget },
    resolveModelProvider,
    ...(writeToolsEnabled || processToolsEnabled
      ? { sideEffectSafetyGate: (durability) => new ProductionSideEffectSafetyGate({ durability, allowedWriteTools: writeToolsEnabled ? ["apply_patch"] : [] }) }
      : {}),
  };
}

/** Maps registry rejections onto the fixed protocol codes the CLI reports. */
function resolveTarget(
  providerName: string,
  model: string,
  providers: Parameters<typeof resolveProviderTarget>[0] | undefined,
): ResolvedProviderTarget {
  try {
    return resolveProviderTarget(providers ?? builtinProviders, { provider: providerName, model });
  } catch (error) {
    if (error instanceof ProviderRegistryError) throw protocolFailure(error.code);
    throw protocolFailure("provider_runtime_unavailable");
  }
}

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortedFailure();
}

function abortedFailure(): ModelProviderError {
  return new ModelProviderError("Provider runtime aborted", { kind: "aborted" });
}

function protocolFailure(code: string): ModelProviderError {
  return new ModelProviderError("Provider runtime rejected the request", { kind: "protocol", code, requestId: null });
}
