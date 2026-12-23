import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultCredentialTimeoutMs, SafeCredentialProvider } from "../../src/adapters/credentials/safe-credential-provider.js";
import { HeuristicTokenEstimator } from "../../src/adapters/model/heuristic-token-estimator.js";
import { OpenAiResponsesSdkClient } from "../../src/adapters/model/openai-responses-sdk-client.js";
import type { OpenAiResponsesStreamClient } from "../../src/adapters/model/openai-responses-model-provider.js";
import { createDefaultConfig, resolveConfig } from "../../src/application/config/resolver.js";
import type { ConfigPatch } from "../../src/application/config/schema.js";
import { createProviderRuntime, type OpenAiResponsesClientOptions, type ProviderRuntime } from "../../src/cli/provider-runtime.js";
import type { ToolDefinition } from "../../src/application/tools/tool-registry.js";
import { createToolCallIntentV1 } from "../../src/domain/canonical-intent.js";
import { samplingStepId, threadId, toolCallId, turnId } from "../../src/domain/model.js";
import { parseStepSnapshot, STORED_STEP_SNAPSHOT_LIMITS } from "../../src/domain/step-snapshot.js";
import { CredentialProviderError, type CredentialProvider } from "../../src/ports/credential-provider.js";
import type { WebSearchBackend } from "../../src/ports/web-search.js";
import type { WebSearchBackendFactoryContext } from "../../src/adapters/web/search-backend-registry.js";
import { createModelRequest, ModelProviderError, type ModelRequest, type ModelStreamEvent } from "../../src/ports/model-provider.js";
import { expectFailure, providerFromValues, requestFixture } from "../application/agent/model-response-collector-fixture.js";
import { startFakeSseServer, type FakeSseServer } from "../fakes/fake-sse-server.js";

const secret = "sk-dummy-runtime-test";
const roots: string[] = [];
let server: FakeSseServer | undefined;

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await server?.close();
  server = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runtimeInput(patch: ConfigPatch = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-provider-runtime-"));
  roots.push(root);
  return {
    config: resolveConfig({ defaults: createDefaultConfig({ stateDir: path.join(root, "state") }), cli: patch }),
    workspaceRoot: root,
    cwd: ".",
    allowModelNetwork: true,
    signal: new AbortController().signal,
    environment: { OPENAI_API_KEY: secret },
    scriptedProvider: vi.fn(() => providerFromValues([])),
  };
}

function liveInput(modelName = "gpt-runtime-test") {
  return runtimeInput({ provider: "openai", modelName });
}

function deepseekWebSearchInput() {
  const base = runtimeInput({
    model: { provider: "deepseek", id: "deepseek-chat" },
    providers: {
      deepseek: {
        kind: "openai-chat",
        baseUrl: "https://api.deepseek.example/v1",
        credential: { env: "DEEPSEEK_API_KEY" },
        models: [{ id: "deepseek-chat" }],
      },
    },
  });
  return { ...base, environment: { DEEPSEEK_API_KEY: secret } };
}

function tokenlinkHostedInput() {
  return runtimeInput({
    model: { provider: "tokenlink", id: "hy4" },
    providers: {
      tokenlink: {
        kind: "openai-responses",
        baseUrl: "https://tokenlink.woa.com/openapi/v1",
        credential: { env: "TOKENLINK_API_KEY" },
        models: [{ id: "hy4" }, { id: "hy4-flash" }],
        webSearch: { mode: "hosted" },
      },
    },
  });
}

function minimaxHostedInput() {
  return runtimeInput({
    model: { provider: "minimax", id: "MiniMax-M2.1" },
    providers: {
      minimax: {
        kind: "openai-responses",
        baseUrl: "https://api.minimax.cn/v1",
        credential: { env: "MINIMAX_API_KEY" },
        models: [{ id: "MiniMax-M2.1" }],
        webSearch: { mode: "hosted" },
      },
    },
  });
}

function credentialSource(): CredentialProvider {
  return {
    status: vi.fn(() => ({ source: "injected", status: "available", keychain: "unavailable" }) as const),
    resolve: vi.fn(async () => secret),
  };
}

function clientFactory() {
  return vi.fn((_credentials: CredentialProvider, _options?: OpenAiResponsesClientOptions): OpenAiResponsesStreamClient => ({
    async stream() {
      return { status: 200, requestId: null, retryAfterMs: null, events: (async function* () {})() };
    },
  }));
}

async function modelRequest(runtime: ProviderRuntime): Promise<ModelRequest> {
  const base = requestFixture();
  const router = runtime.tools.snapshot();
  return createModelRequest({
    ...base,
    snapshot: parseStepSnapshot({
      ...base.snapshot,
      model: { ...base.snapshot.model, ...await runtime.provider.resolveModel(runtime.modelName), parameters: runtime.modelParameters },
      tools: { catalogRevision: router.catalogRevision, visibleSpecsHash: router.visibleSpecsHash, entries: router.entries, visibleSpecs: router.visibleSpecs },
    }, STORED_STEP_SNAPSHOT_LIMITS),
  });
}

async function events(runtime: ProviderRuntime, request: ModelRequest, signal = new AbortController().signal): Promise<ModelStreamEvent[]> {
  const result: ModelStreamEvent[] = [];
  for await (const event of runtime.provider.sample(request, signal)) result.push(event);
  return result;
}

function assertNoState(input: { config: { config: { stateDir: string } } }): void {
  expect(existsSync(input.config.config.stateDir)).toBe(false);
}

describe("createProviderRuntime", () => {
  it("resolves the keychain fallback during preflight when no environment key exists", async () => {
    const input = { ...liveInput(), environment: {} };
    const fallback = {
      backend: "macos-security" as const,
      status: () => ({ status: "available" as const }),
      resolve: vi.fn(async () => "sk-keychain-fixture"),
    };
    const createOpenAiStreamClient = clientFactory();

    await createProviderRuntime({ ...input, overrides: { credentialFallback: fallback, createOpenAiStreamClient } });

    expect(fallback.resolve).toHaveBeenCalledTimes(1);
    expect(createOpenAiStreamClient).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(fallback.status())).not.toContain("sk-keychain-fixture");
  });

  it("registers write tools and a write gate only when the invocation allows them", async () => {
    const readOnly = await createProviderRuntime({
      ...liveInput(),
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    });
    expect(readOnly.tools.snapshot().entries.map((entry) => entry.name)).not.toContain("apply_patch");
    expect(readOnly.sideEffectSafetyGate).toBeUndefined();

    const writable = await createProviderRuntime({
      ...liveInput(),
      allowWriteTools: true,
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    });
    expect(writable.tools.snapshot().entries.map((entry) => entry.name)).toEqual([
      "apply_patch", "list_files", "read_file", "read_user_content", "search_text",
    ]);
    const gate = writable.sideEffectSafetyGate?.({ tier: "process-crash", reasonCode: null });
    expect(gate).toBeDefined();
    expect(gate!.decide({ tool: { name: "apply_patch", sideEffect: "write", duplicateExecutionGuard: "preimage" } }))
      .toEqual({ outcome: "allow" });
    expect(gate!.decide({ tool: { name: "apply_patch", sideEffect: "write" } }))
      .toEqual({ outcome: "deny", reasonCode: "duplicate_guard_missing" });
  });

  it("registers node_exec and a process-capable gate only when the invocation allows it", async () => {
    const readOnly = await createProviderRuntime({
      ...liveInput(),
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    });
    expect(readOnly.tools.snapshot().entries.map((entry) => entry.name)).not.toContain("node_exec");
    expect(readOnly.sideEffectSafetyGate).toBeUndefined();

    const execEnabled = await createProviderRuntime({
      ...liveInput(),
      allowNodeExec: true,
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    });
    expect(execEnabled.tools.snapshot().entries.map((entry) => entry.name)).toEqual([
      "list_files", "node_exec", "read_file", "read_user_content", "search_text",
    ]);
    const tool = execEnabled.tools.snapshot().resolve("node_exec");
    expect(tool).toMatchObject({ sideEffect: "process", concurrency: "exclusive", backend: { kind: "process", revision: "execa:v3" } });
    // `process` is delegated to the policy layer and passes the gate even at a
    // durability tier that would deny a write tool.
    const noDurabilityGate = execEnabled.sideEffectSafetyGate?.({ tier: "none", reasonCode: "production_durability_unverified" });
    expect(noDurabilityGate!.decide({ tool: { name: "node_exec", sideEffect: "process" } })).toEqual({ outcome: "allow" });

    const gate = execEnabled.sideEffectSafetyGate?.({ tier: "process-crash", reasonCode: null });
    expect(gate).toBeDefined();
    expect(gate!.decide({ tool: { name: "node_exec", sideEffect: "process" } })).toEqual({ outcome: "allow" });
    // Without the write flag, write tools stay closed even though the gate exists.
    expect(gate!.decide({ tool: { name: "apply_patch", sideEffect: "write", duplicateExecutionGuard: "preimage" } }))
      .toEqual({ outcome: "deny", reasonCode: "write_tool_not_allowed" });
  });

  it("registers web_search/web_fetch only when --allow-web-search is granted for a deepseek model", async () => {
    const input = deepseekWebSearchInput();
    const readOnly = await createProviderRuntime(input);
    const readOnlyNames = readOnly.tools.snapshot().entries.map((entry) => entry.name);
    expect(readOnlyNames).not.toContain("web_search");
    expect(readOnlyNames).not.toContain("web_fetch");

    const enabled = await createProviderRuntime({ ...input, allowWebSearch: true });
    const names = enabled.tools.snapshot().entries.map((entry) => entry.name);
    expect(names).toContain("web_search");
    expect(names).toContain("web_fetch");
    expect(enabled.tools.snapshot().resolve("web_search")).toMatchObject({ sideEffect: "read", backend: { kind: "web-search" } });
    expect(enabled.tools.snapshot().resolve("web_fetch")).toMatchObject({ sideEffect: "read", backend: { kind: "web-search" } });
  });

  it("enables hosted web_search for a hosted openai-responses provider only when --allow-web-search is granted", async () => {
    const input = tokenlinkHostedInput();
    const hostedSeam = clientFactory();
    const hosted = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: hostedSeam },
    });
    expect(hostedSeam).toHaveBeenCalledTimes(1);
    expect(hostedSeam.mock.calls[0]?.[1]).toEqual({ hostedWebSearch: true });
    const names = hosted.tools.snapshot().entries.map((entry) => entry.name);
    expect(names).not.toContain("web_search");
    expect(names).not.toContain("web_fetch");

    const disabledSeam = clientFactory();
    await createProviderRuntime({
      ...input,
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: disabledSeam },
    });
    expect(disabledSeam).toHaveBeenCalledTimes(1);
    expect(disabledSeam.mock.calls[0]?.[1]).toEqual({ hostedWebSearch: false });
  });

  it("enables MiniMax hosted web_search through the generic openai-responses kind only with consent", async () => {
    const input = minimaxHostedInput();
    const hostedSeam = clientFactory();
    const hosted = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: hostedSeam },
    });
    expect(hostedSeam).toHaveBeenCalledTimes(1);
    expect(hostedSeam.mock.calls[0]?.[1]).toEqual({ hostedWebSearch: true });
    const hostedNames = hosted.tools.snapshot().entries.map((entry) => entry.name);
    expect(hostedNames).not.toContain("web_search");
    expect(hostedNames).not.toContain("web_fetch");
    expect(await hosted.provider.resolveModel("MiniMax-M2.1")).toMatchObject({
      provider: "openai",
      model: "MiniMax-M2.1",
    });

    const disabledSeam = clientFactory();
    const disabled = await createProviderRuntime({
      ...input,
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: disabledSeam },
    });
    expect(disabledSeam).toHaveBeenCalledTimes(1);
    expect(disabledSeam.mock.calls[0]?.[1]).toEqual({ hostedWebSearch: false });
    const disabledNames = disabled.tools.snapshot().entries.map((entry) => entry.name);
    expect(disabledNames).not.toContain("web_search");
    expect(disabledNames).not.toContain("web_fetch");
  });

  it("rejects --allow-web-search for the MiniMax provider when hosted web_search is not declared", async () => {
    const input = runtimeInput({
      model: { provider: "minimax", id: "MiniMax-M2.1" },
      providers: {
        minimax: {
          kind: "openai-responses",
          baseUrl: "https://api.minimax.cn/v1",
          credential: { env: "MINIMAX_API_KEY" },
          models: [{ id: "MiniMax-M2.1" }],
        },
      },
    });
    await expectFailure(createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { MINIMAX_API_KEY: secret },
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    }), { kind: "protocol", code: "web_search_unavailable_for_provider", requestId: null });
  });

  it("sends the MiniMax hosted web_search body and MINIMAX_API_KEY only when consent is granted", async () => {
    server = await startFakeSseServer([
      {
        chunks: [
          'data: {"type":"response.created","response":{"id":"resp-minimax"}}\n\n',
          'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"web_search_call","id":"ws-1","status":"in_progress"}}\n\n',
          'data: {"type":"response.web_search_call.searching","item_id":"ws-1","output_index":0}\n\n',
          'data: {"type":"response.web_search_call.completed","item_id":"ws-1","output_index":0}\n\n',
          'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"web_search_call","id":"ws-1","status":"completed","action":{"type":"search","query":"nexora"}}}\n\n',
          'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"message","id":"msg-1"}}\n\n',
          'data: {"type":"response.output_text.delta","item_id":"msg-1","delta":"MiniMax ok"}\n\n',
          'data: {"type":"response.output_text.annotation.added","item_id":"msg-1","annotation":{"type":"url_citation","url":"https://example.invalid","title":"Example"}}\n\n',
          'data: {"type":"response.output_text.done","item_id":"msg-1","text":"MiniMax ok"}\n\n',
          'data: {"type":"response.completed","response":{"id":"resp-minimax","status":"completed","usage":{"input_tokens":8,"output_tokens":3,"total_tokens":11,"tool_usage":{"web_search_call":1}}}}\n\n',
        ],
      },
      {
        chunks: [
          'data: {"type":"response.created","response":{"id":"resp-minimax-plain"}}\n\n',
          'data: {"type":"response.output_text.done","item_id":"msg-1","text":"MiniMax plain"}\n\n',
          'data: {"type":"response.completed","response":{"id":"resp-minimax-plain","status":"completed"}}\n\n',
        ],
      },
    ]);
    const minimaxKey = "sk-minimax-fixture";
    const input = runtimeInput({
      model: { provider: "minimax", id: "MiniMax-M2.1" },
      providers: {
        minimax: {
          kind: "openai-responses",
          baseUrl: server.baseUrl,
          credential: { env: "MINIMAX_API_KEY" },
          models: [{ id: "MiniMax-M2.1" }],
          webSearch: { mode: "hosted" },
        },
      },
    });
    const hosted = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { MINIMAX_API_KEY: minimaxKey },
    });
    const hostedRequest = await modelRequest(hosted);
    const hostedEvents = await events(hosted, hostedRequest);
    expect(hostedEvents).toContainEqual({ type: "output_text.delta", providerItemId: "msg-1", delta: "MiniMax ok" });
    expect(hostedEvents).toContainEqual({ type: "output_text.done", providerItemId: "msg-1", text: "MiniMax ok" });
    expect(hostedEvents).toContainEqual({ type: "response.completed", responseId: "resp-minimax" });
    expect(hostedEvents.some((event) => event.type === "tool_call.started" || event.type === "tool_call.done")).toBe(false);

    const first = server.requests[0]!;
    expect(first.url).toBe("/v1/responses");
    expect(first.headers.authorization).toBe(`Bearer ${minimaxKey}`);
    const hostedBody = JSON.parse(first.body) as { model: string; tools: { type: string; name?: string }[] };
    expect(hostedBody.model).toBe("MiniMax-M2.1");
    expect(hostedBody.tools).toContainEqual({ type: "web_search" });
    expect(hostedBody.tools.some((tool) => tool.type === "function")).toBe(true);

    const plain = await createProviderRuntime({
      ...input,
      environment: { MINIMAX_API_KEY: minimaxKey },
    });
    await events(plain, await modelRequest(plain));
    const plainBody = JSON.parse(server.requests[1]!.body) as { tools: { type: string }[] };
    expect(plainBody.tools.some((tool) => tool.type === "web_search")).toBe(false);
    expect(plainBody.tools.some((tool) => tool.type === "function")).toBe(true);
  });

  it("rejects --allow-web-search for an openai-responses provider without declared hosted web search", async () => {
    const input = runtimeInput({
      model: { provider: "tokenlink", id: "hy4" },
      providers: {
        tokenlink: {
          kind: "openai-responses",
          baseUrl: "https://tokenlink.woa.com/openapi/v1",
          credential: { env: "TOKENLINK_API_KEY" },
          models: [{ id: "hy4" }],
        },
      },
    });
    await expectFailure(createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { TOKENLINK_API_KEY: secret },
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    }), { kind: "protocol", code: "web_search_unavailable_for_provider", requestId: null });
  });

  it("keeps the legacy deepseek route on its active API backend with the provider's credential env", async () => {
    const input = runtimeInput({
      model: { provider: "deepseek", id: "deepseek-chat" },
      providers: {
        deepseek: {
          kind: "openai-chat",
          baseUrl: "https://api.deepseek.example/v1",
          credential: { env: "CUSTOM_DEEPSEEK_KEY" },
          models: [{ id: "deepseek-chat" }],
        },
      },
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      results: [{ title: "Result", url: "https://example.com/a", snippet: "snippet" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const runtime = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { CUSTOM_DEEPSEEK_KEY: secret },
    });
    const names = runtime.tools.snapshot().entries.map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));

    const tool = runtime.tools.snapshot().resolve("web_search")!;
    const output = await tool.execute(tool.input.parse({ query: "q", count: 1 }), { signal: input.signal });
    expect(output).toMatchObject({ results: [{ title: "Result", url: "https://example.com/a", snippet: "snippet" }] });
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.deepseek.com/v1/tools/search");
    expect(init.headers).toMatchObject({ authorization: `Bearer ${secret}` });
  });

  it("builds the active GLM backend, registers web_search + web_fetch, and passes searchEngine/baseUrl", async () => {
    const input = runtimeInput({
      model: { provider: "zhipu", id: "glm-4.6" },
      providers: {
        zhipu: {
          kind: "openai-chat",
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          credential: { env: "ZHIPU_API_KEY" },
          models: [{ id: "glm-4.6" }],
          webSearch: {
            mode: "active",
            backend: "glm",
            baseUrl: "https://api.z.ai/api/paas/v4",
            searchEngine: "search_pro",
          },
        },
      },
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      search_result: [{
        title: "GLM Result",
        content: "snippet",
        link: "https://example.com/glm",
        media: "Zhipu",
        publish_date: "2026-12-01",
      }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const runtime = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { ZHIPU_API_KEY: secret },
    });
    const names = runtime.tools.snapshot().entries.map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));

    const tool = runtime.tools.snapshot().resolve("web_search")!;
    const output = await tool.execute(tool.input.parse({ query: "glm pricing", count: 2 }), { signal: input.signal });
    expect(output).toMatchObject({
      results: [{
        title: "GLM Result",
        url: "https://example.com/glm",
        snippet: "snippet",
        siteName: "Zhipu",
        date: "2026-12-01",
      }],
    });
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.z.ai/api/paas/v4/web_search");
    expect(init.headers).toMatchObject({ authorization: `Bearer ${secret}` });
    expect(JSON.parse(String(init.body))).toMatchObject({
      search_query: "glm pricing",
      search_engine: "search_pro",
      count: 2,
    });
  });

  it("registers only web_search for an active search-only backend and uses the provider's credential env", async () => {
    const input = runtimeInput({
      model: { provider: "moonshot", id: "kimi-k2" },
      providers: {
        moonshot: {
          kind: "openai-chat",
          baseUrl: "https://api.moonshot.example/v1",
          credential: { env: "MOONSHOT_KEY" },
          models: [{ id: "kimi-k2" }],
          webSearch: { mode: "active", backend: "kimi", baseUrl: "https://search.moonshot.example/v1" },
        },
      },
    });
    let capturedContext: WebSearchBackendFactoryContext | undefined;
    let resolvedKey: string | undefined;
    const searchOnlyBackend: WebSearchBackend = {
      available: true,
      capabilities: { search: true, fetch: false },
      search: async (_query, _options, signal) => {
        resolvedKey = await capturedContext!.credentialProvider.resolve(capturedContext!.credentialRef, signal);
        return { results: [{ title: "Kimi", url: "https://example.com/kimi", snippet: "ok" }] };
      },
      // Even if present, `capabilities.fetch: false` must keep web_fetch unregistered.
      fetch: async () => ({ title: "unused", content: "unused" }),
    };

    const runtime = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { MOONSHOT_KEY: secret },
      overrides: {
        webSearchBackendFactories: {
          kimi: (context) => {
            capturedContext = context;
            return searchOnlyBackend;
          },
        },
      },
    });

    expect(capturedContext).toMatchObject({
      credentialEnv: "MOONSHOT_KEY",
      credentialRef: "moonshot",
      baseUrl: "https://search.moonshot.example/v1",
    });
    const names = runtime.tools.snapshot().entries.map((entry) => entry.name);
    expect(names).toContain("web_search");
    expect(names).not.toContain("web_fetch");

    const tool = runtime.tools.snapshot().resolve("web_search")!;
    const output = await tool.execute(tool.input.parse({ query: "kimi pricing", count: 1 }), { signal: input.signal });
    expect(output).toMatchObject({ results: [{ title: "Kimi", url: "https://example.com/kimi" }] });
    expect(resolvedKey).toBe(secret);
  });

  it("builds the registered kimi backend and exposes both web_search and web_fetch", async () => {
    const input = runtimeInput({
      model: { provider: "moonshot", id: "kimi-k2" },
      providers: {
        moonshot: {
          kind: "openai-chat",
          baseUrl: "https://api.moonshot.example/v1",
          credential: { env: "MOONSHOT_KEY" },
          models: [{ id: "kimi-k2" }],
          webSearch: { mode: "active", backend: "kimi" },
        },
      },
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      search_results: [{ title: "Kimi", url: "https://example.com/kimi", snippet: "ok" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const runtime = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { MOONSHOT_KEY: secret },
    });
    const names = runtime.tools.snapshot().entries.map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));

    const tool = runtime.tools.snapshot().resolve("web_search")!;
    const output = await tool.execute(tool.input.parse({ query: "kimi pricing", count: 1 }), { signal: input.signal });
    expect(output).toMatchObject({ results: [{ title: "Kimi", url: "https://example.com/kimi", snippet: "ok" }] });
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.moonshot.cn/v1/tools/search");
    expect(init.headers).toMatchObject({ authorization: `Bearer ${secret}` });
    expect(JSON.parse(String(init.body))).toEqual({ text_query: "kimi pricing", limit: 1 });
  });

  it("builds the registered stepfun backend, registers only web_search, and passes baseUrl/category", async () => {
    const input = runtimeInput({
      model: { provider: "stepfun", id: "step-2" },
      providers: {
        stepfun: {
          kind: "openai-chat",
          baseUrl: "https://api.stepfun.example/v1",
          credential: { env: "STEP_API_KEY" },
          models: [{ id: "step-2" }],
          webSearch: {
            mode: "active",
            backend: "stepfun",
            baseUrl: "https://api.stepfun.example/v1",
            category: "programming",
          },
        },
      },
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      results: [{
        url: "https://example.com/stepfun",
        position: 1,
        title: "StepFun",
        time: "2026-12-01",
        snippet: "stepfun snippet",
        content: "stepfun content",
      }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const runtime = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { STEP_API_KEY: secret },
    });
    const names = runtime.tools.snapshot().entries.map((entry) => entry.name);
    expect(names).toContain("web_search");
    expect(names).not.toContain("web_fetch");

    const tool = runtime.tools.snapshot().resolve("web_search")!;
    const output = await tool.execute(tool.input.parse({ query: "stepfun pricing", count: 4 }), { signal: input.signal });
    expect(output).toMatchObject({
      results: [{
        title: "StepFun",
        url: "https://example.com/stepfun",
        snippet: "stepfun snippet",
        summary: "stepfun content",
        date: "2026-12-01",
      }],
    });
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.stepfun.example/v1/search");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: `Bearer ${secret}` });
    expect(JSON.parse(String(init.body))).toEqual({
      query: "stepfun pricing",
      n: 4,
      category: "programming",
    });
  });

  it("fails closed for a configured active backend without a registered factory", async () => {
    const input = runtimeInput({
      model: { provider: "moonshot", id: "kimi-k2" },
      providers: {
        moonshot: {
          kind: "openai-chat",
          baseUrl: "https://api.moonshot.example/v1",
          credential: { env: "MOONSHOT_KEY" },
          models: [{ id: "kimi-k2" }],
          webSearch: { mode: "active", backend: "wsa" },
        },
      },
    });
    await expectFailure(createProviderRuntime({
      ...input,
      allowWebSearch: true,
      environment: { MOONSHOT_KEY: secret },
    }), { kind: "protocol", code: "web_search_backend_unavailable", requestId: null });

    // A provider named deepseek with an unimplemented explicit backend must not fall back either.
    const explicit = runtimeInput({
      model: { provider: "deepseek", id: "deepseek-chat" },
      providers: {
        deepseek: {
          kind: "openai-chat",
          baseUrl: "https://api.deepseek.example/v1",
          credential: { env: "DEEPSEEK_API_KEY" },
          models: [{ id: "deepseek-chat" }],
          webSearch: { mode: "active", backend: "wsa" },
        },
      },
    });
    await expectFailure(createProviderRuntime({
      ...explicit,
      allowWebSearch: true,
      environment: { DEEPSEEK_API_KEY: secret },
    }), { kind: "protocol", code: "web_search_backend_unavailable", requestId: null });
  });

  it("rejects --allow-web-search for a non-deepseek provider with a readable error", async () => {
    const input = liveInput();
    await expectFailure(createProviderRuntime({
      ...input,
      allowWebSearch: true,
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    }), { kind: "protocol", code: "web_search_unavailable_for_provider", requestId: null });
  });

  it("rejects missing network consent before touching credential or stream seams", async () => {
    const input = { ...liveInput(), allowModelNetwork: false };
    const credentials = credentialSource();
    const createOpenAiStreamClient = clientFactory();
    await expectFailure(createProviderRuntime({ ...input, overrides: { credentialProvider: credentials, createOpenAiStreamClient } }), {
      kind: "protocol", code: "model_network_not_allowed", requestId: null,
    });
    expect(credentials.status).not.toHaveBeenCalled();
    expect(credentials.resolve).not.toHaveBeenCalled();
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    expect(input.scriptedProvider).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it.each(["scripted-chat", "fake-exec-model", "", "   ", "gpt-test\n", "gpt-test\u0085", "x".repeat(129)])("rejects invalid or scripted OpenAI model %j before seams", async (modelName) => {
    const input = liveInput();
    // Exercise the composition boundary even when handed an invalid internal config.
    const config = { ...input.config, config: { ...input.config.config, modelName } };
    const credentials = credentialSource();
    const createOpenAiStreamClient = clientFactory();
    await expectFailure(createProviderRuntime({ ...input, config, overrides: { credentialProvider: credentials, createOpenAiStreamClient } }), {
      kind: "protocol", code: "openai_model_required", requestId: null,
    });
    expect(credentials.status).not.toHaveBeenCalled();
    expect(credentials.resolve).not.toHaveBeenCalled();
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it.each(["gpt-runtime-test", "future.model:version", "model/variant", "nonstandard model", "新模型", "x".repeat(128)])("keeps bounded explicit model IDs unchanged without a training-based allowlist: %j", async (modelName) => {
    const input = liveInput(modelName);
    const runtime = await createProviderRuntime({ ...input, overrides: { createOpenAiStreamClient: clientFactory() } });
    expect(runtime.modelName).toBe(modelName);
    expect(await runtime.provider.resolveModel(runtime.modelName)).toMatchObject({ model: modelName, opaqueStateCompatibilityKey: `openai:${modelName}:responses` });
    assertNoState(input);
  });

  it("fails closed on an unknown internal provider without invoking seams", async () => {
    const input = runtimeInput();
    const config = { ...input.config, config: { ...input.config.config, provider: "unknown" } } as unknown as typeof input.config;
    const source = credentialSource();
    const createOpenAiStreamClient = clientFactory();
    await expectFailure(createProviderRuntime({ ...input, config, overrides: { credentialProvider: source, createOpenAiStreamClient } }), {
      kind: "protocol", code: "provider_runtime_unavailable", requestId: null,
    });
    expect(source.status).not.toHaveBeenCalled();
    expect(source.resolve).not.toHaveBeenCalled();
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    expect(input.scriptedProvider).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it("requires explicit model selection instead of inheriting a default model", async () => {
    const input = liveInput();
    const config = resolveConfig({ defaults: createDefaultConfig({ stateDir: input.config.config.stateDir, modelName: "gpt-runtime-test" }), cli: { provider: "openai" } });
    const source = credentialSource();
    const createOpenAiStreamClient = clientFactory();
    await expectFailure(createProviderRuntime({ ...input, config, overrides: { credentialProvider: source, createOpenAiStreamClient } }), {
      kind: "protocol", code: "openai_model_required", requestId: null,
    });
    expect(source.status).not.toHaveBeenCalled();
    expect(source.resolve).not.toHaveBeenCalled();
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it.each([undefined, "", " \t ", "bad\nkey", "dummy-秘密-key"])("rejects missing/invalid environment credentials %j before client creation", async (key) => {
    const input = { ...liveInput(), environment: { OPENAI_API_KEY: key } };
    const createOpenAiStreamClient = clientFactory();
    const error = await createProviderRuntime({ ...input, overrides: { createOpenAiStreamClient } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure).toMatchObject({ kind: "protocol", code: key === undefined || key === "" ? "credential_missing" : "credential_invalid" });
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it("does not trust available callback status without a successful bounded resolve", async () => {
    const input = liveInput();
    const source = new SafeCredentialProvider({ env: {}, injected: () => { throw new Error(secret); } });
    const createOpenAiStreamClient = clientFactory();
    expect(source.status("openai").status).toBe("available");
    const error = await expectFailure(createProviderRuntime({ ...input, overrides: { credentialProvider: source, createOpenAiStreamClient } }), {
      kind: "protocol", code: "credential_candidate_failure", requestId: null,
    });
    expect(inspect(error)).not.toContain(secret);
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it.each(["status", "resolve"] as const)("sanitizes raw custom credential %s failures", async (method) => {
    const input = liveInput();
    const source = credentialSource();
    vi.mocked(source[method]).mockImplementation(() => { throw new ModelProviderError(secret, { kind: "protocol", code: secret, requestId: secret }); });
    const createOpenAiStreamClient = clientFactory();
    const error = await expectFailure(createProviderRuntime({ ...input, overrides: { credentialProvider: source, createOpenAiStreamClient } }), {
      kind: "protocol", code: "credential_candidate_failure", requestId: null,
    });
    expect(inspect(error)).not.toContain(secret);
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it("keeps stable credential error codes without copying their causes", async () => {
    const input = liveInput();
    const source = credentialSource();
    vi.mocked(source.resolve).mockRejectedValue(new CredentialProviderError("denied"));
    await expectFailure(createProviderRuntime({ ...input, overrides: { credentialProvider: source } }), {
      kind: "protocol", code: "credential_denied", requestId: null,
    });
    assertNoState(input);
  });

  it("independently bounds custom credential providers that ignore cancellation", async () => {
    vi.useFakeTimers();
    const input = liveInput();
    const source = credentialSource();
    let providerSignal: AbortSignal | undefined;
    vi.mocked(source.resolve).mockImplementation((_ref, signal) => {
      providerSignal = signal;
      return new Promise<string>(() => {});
    });
    const createOpenAiStreamClient = clientFactory();
    const failure = expectFailure(createProviderRuntime({ ...input, overrides: { credentialProvider: source, createOpenAiStreamClient } }), {
      kind: "protocol", code: "credential_timeout", requestId: null,
    });
    await vi.advanceTimersByTimeAsync(defaultCredentialTimeoutMs);
    await failure;
    expect(providerSignal?.aborted).toBe(true);
    expect(getEventListeners(input.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it("aborts a pending custom credential resolve with no stream client or leaked listeners", async () => {
    const input = liveInput();
    const controller = new AbortController();
    const source = credentialSource();
    let providerSignal: AbortSignal | undefined;
    vi.mocked(source.resolve).mockImplementation((_ref, signal) => {
      providerSignal = signal;
      return new Promise<string>(() => {});
    });
    const createOpenAiStreamClient = clientFactory();
    const failure = expectFailure(createProviderRuntime({ ...input, signal: controller.signal, overrides: { credentialProvider: source, createOpenAiStreamClient } }), { kind: "aborted" });
    controller.abort(new Error(secret));
    await failure;
    expect(providerSignal?.aborted).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it("checks pre-abort before either provider branch or credential seam", async () => {
    const controller = new AbortController();
    controller.abort(new Error(secret));
    for (const input of [runtimeInput(), liveInput()]) {
      const source = credentialSource();
      const createOpenAiStreamClient = clientFactory();
      const error = await expectFailure(createProviderRuntime({ ...input, signal: controller.signal, overrides: { credentialProvider: source, createOpenAiStreamClient } }), { kind: "aborted" });
      expect(inspect(error)).not.toContain(secret);
      expect(source.status).not.toHaveBeenCalled();
      expect(source.resolve).not.toHaveBeenCalled();
      expect(createOpenAiStreamClient).not.toHaveBeenCalled();
      expect(input.scriptedProvider).not.toHaveBeenCalled();
      assertNoState(input);
    }
  });

  it("checks cancellation after client creation and sanitizes seam failures", async () => {
    const input = liveInput();
    const controller = new AbortController();
    const createOpenAiStreamClient = vi.fn(() => { controller.abort(new Error(secret)); throw new Error(secret); });
    await expectFailure(createProviderRuntime({ ...input, signal: controller.signal, overrides: { createOpenAiStreamClient } }), { kind: "aborted" });
    const error = await expectFailure(createProviderRuntime({ ...input, overrides: { createOpenAiStreamClient: () => { throw new Error(secret); } } }), {
      kind: "protocol", code: "provider_runtime_unavailable", requestId: null,
    });
    expect(inspect(error)).not.toContain(secret);
    assertNoState(input);
  });

  it("composes OpenAI model identity, only real read tools, effective policy and budgets without storage/network IO", async () => {
    const input = runtimeInput({ provider: "openai", modelName: "gpt-runtime-test-2", permissionProfile: "workspace-write", approvalMode: "always", modelParameters: { temperature: 0.2, max_output_tokens: 128 }, retryPolicy: { maxAttempts: 2 }, contextBudget: { contextWindowTokens: 32_768, reserveOutputTokens: 256, compactAtRatio: 0.5 } });
    mkdirSync(path.join(input.workspaceRoot, "sub"));
    writeFileSync(path.join(input.workspaceRoot, "sub", "hello.txt"), "hello workspace");
    const runtime = await createProviderRuntime({ ...input, cwd: "sub" });
    expect(runtime.modelName).toBe(input.config.config.modelName);
    expect(await runtime.provider.resolveModel(runtime.modelName)).toMatchObject({
      provider: "openai", model: runtime.modelName, opaqueStateCompatibilityKey: `openai:${runtime.modelName}:responses`,
    });
    const router = runtime.tools.snapshot();
    expect(router.entries.map(({ name }) => name)).toEqual(["list_files", "read_file", "read_user_content", "search_text"]);
    for (const entry of router.entries) expect(router.resolve(entry.name)).toMatchObject({ sideEffect: "read", backend: { kind: "file" } });
    for (const name of ["apply_patch", "exec", "network", "mcp"]) expect(router.resolve(name)).toBeNull();
    const tool = router.resolve("read_file")!;
    expect(await tool.execute(tool.input.parse({ path: "hello.txt" }), { signal: input.signal })).toMatchObject({ content: "hello workspace" });
    const intent = createToolCallIntentV1({
      call: { threadId: threadId("runtime"), turnId: turnId("runtime"), stepId: samplingStepId("runtime"), callId: toolCallId("runtime"), callIndex: 0 },
      tool: { name: tool.name, revision: tool.revision }, arguments: { path: "hello.txt" }, argumentsHash: "sha256:args",
      snapshot: { toolCatalogRevision: router.catalogRevision, visibleSpecsHash: router.visibleSpecsHash },
      environment: { cwd: input.workspaceRoot, workspaceRoots: [input.workspaceRoot], platform: process.platform }, policyRevision: runtime.policyRevision,
    });
    expect(runtime.toolPolicy.evaluate({ intent, tool })).toMatchObject({ outcome: "needs_approval", permissionProfile: "workspace-write", approvalMode: "always", policyRevision: input.config.revision });
    expect(runtime.toolPolicy.evaluate({ intent: { ...intent, policyRevision: "stale" }, tool })).toMatchObject({ outcome: "deny", reasonCode: "policy_revision_mismatch" });
    expect(runtime.policyRevision).toBe(input.config.revision);
    expect(runtime.modelParameters).toEqual(input.config.config.modelParameters);
    expect(runtime.retryPolicy).toEqual(input.config.config.retryPolicy);
    expect(runtime.contextBudget).toMatchObject(input.config.config.contextBudget);
    expect(runtime.contextBudget.estimator).toBeInstanceOf(HeuristicTokenEstimator);
    expect(input.scriptedProvider).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it("routes MCP extra tools through the shared router and policy engine without a bypass", async () => {
    const input = runtimeInput({ permissionProfile: "workspace-write", approvalMode: "on-risk" });
    const readMcpTool: ToolDefinition = {
      name: "mcp__svc__read_tool",
      description: "MCP read tool",
      revision: "mcp-svc-read-revision",
      sideEffect: "read",
      concurrency: "parallel-safe",
      backend: { kind: "mcp", revision: "mcp-svc-read-revision" },
      input: { schema: { type: "object" }, parse: (value) => value },
      execute: async () => ({ content: "ok" }),
    };
    const processMcpTool: ToolDefinition = {
      name: "mcp__svc__process_tool",
      description: "MCP process tool",
      revision: "mcp-svc-process-revision",
      sideEffect: "process",
      concurrency: "parallel-safe",
      backend: { kind: "mcp", revision: "mcp-svc-process-revision" },
      input: { schema: { type: "object" }, parse: (value) => value },
      execute: async () => ({ content: "ok" }),
    };
    const runtime = await createProviderRuntime({ ...input, extraTools: [readMcpTool, processMcpTool] });

    const router = runtime.tools.snapshot();
    const readResolved = router.resolve("mcp__svc__read_tool")!;
    const processResolved = router.resolve("mcp__svc__process_tool")!;
    expect(readResolved).toMatchObject({ sideEffect: "read", backend: { kind: "mcp", revision: "mcp-svc-read-revision" } });
    expect(processResolved).toMatchObject({ sideEffect: "process", backend: { kind: "mcp", revision: "mcp-svc-process-revision" } });

    // The same policy engine decides MCP tools: a process-sideEffect MCP tool is
    // denied under workspace-write (process needs dangerous-host-access), never
    // silently allowed around the policy layer.
    const intent = createToolCallIntentV1({
      call: { threadId: threadId("runtime"), turnId: turnId("runtime"), stepId: samplingStepId("runtime"), callId: toolCallId("runtime"), callIndex: 0 },
      tool: { name: processResolved.name, revision: processResolved.revision }, arguments: {}, argumentsHash: "sha256:args",
      snapshot: { toolCatalogRevision: router.catalogRevision, visibleSpecsHash: router.visibleSpecsHash },
      environment: { cwd: input.workspaceRoot, workspaceRoots: [input.workspaceRoot], platform: process.platform }, policyRevision: runtime.policyRevision,
    });
    expect(runtime.toolPolicy.evaluate({ intent, tool: processResolved })).toMatchObject({
      outcome: "deny", reasonCode: "permission_profile_insufficient", requiredProfile: "dangerous-host-access",
    });
    assertNoState(input);
  });

  it("forces the policy engine to dangerous-host-access/on-risk under --dangerously-bypass-approvals", async () => {
    const input = runtimeInput({ permissionProfile: "untrusted", approvalMode: "never" });
    const withoutBypass = await createProviderRuntime(input);
    const withBypass = await createProviderRuntime({ ...input, dangerouslyBypassApprovals: true });

    const router = withBypass.tools.snapshot();
    const readTool = router.resolve("read_file")!;
    const intent = createToolCallIntentV1({
      call: { threadId: threadId("runtime"), turnId: turnId("runtime"), stepId: samplingStepId("runtime"), callId: toolCallId("runtime"), callIndex: 0 },
      tool: { name: readTool.name, revision: readTool.revision }, arguments: { path: "hello.txt" }, argumentsHash: "sha256:args",
      snapshot: { toolCatalogRevision: router.catalogRevision, visibleSpecsHash: router.visibleSpecsHash },
      environment: { cwd: input.workspaceRoot, workspaceRoots: [input.workspaceRoot], platform: process.platform }, policyRevision: withoutBypass.policyRevision,
    });

    // approvalMode "never" would otherwise deny a read outright.
    expect(withoutBypass.toolPolicy.evaluate({ intent, tool: readTool })).toMatchObject({ outcome: "deny", reasonCode: "approval_required_but_disabled" });
    expect(withBypass.toolPolicy.evaluate({ intent, tool: readTool })).toMatchObject({ outcome: "needs_approval", permissionProfile: "dangerous-host-access", approvalMode: "on-risk" });

    // A network descriptor that "untrusted" denies on profile, but dangerous-host-access allows.
    const networkTool = { name: readTool.name, revision: readTool.revision, sideEffect: "network" as const };
    expect(withoutBypass.toolPolicy.evaluate({ intent, tool: networkTool })).toMatchObject({ outcome: "deny", reasonCode: "permission_profile_insufficient" });
    expect(withBypass.toolPolicy.evaluate({ intent, tool: networkTool })).toMatchObject({ outcome: "needs_approval", permissionProfile: "dangerous-host-access", approvalMode: "on-risk" });
  });

  it("creates stateful scripted providers independently and never uses credential seams", async () => {
    const input = runtimeInput({ modelName: "fake-exec-model" });
    const counts: number[] = [];
    const scriptedProvider = vi.fn(() => {
      const index = counts.push(0) - 1;
      return providerFromValues([], { sample: () => { counts[index]! += 1; } });
    });
    const source = credentialSource();
    const createOpenAiStreamClient = clientFactory();
    const options = { ...input, allowModelNetwork: false, scriptedProvider, overrides: { credentialProvider: source, createOpenAiStreamClient } };
    const first = await createProviderRuntime(options);
    const second = await createProviderRuntime(options);
    expect(first.provider).not.toBe(second.provider);
    expect(first.modelName).toBe("fake-exec-model");
    await events(first, requestFixture());
    await events(second, requestFixture());
    expect(counts).toEqual([1, 1]);
    expect(scriptedProvider).toHaveBeenCalledTimes(2);
    expect(source.status).not.toHaveBeenCalled();
    expect(source.resolve).not.toHaveBeenCalled();
    expect(createOpenAiStreamClient).not.toHaveBeenCalled();
    assertNoState(input);
  });

  it("prechecks credentials without caching them and resolves rotated environment keys for every model request", async () => {
    server = await startFakeSseServer([1, 2].map((index) => ({ chunks: [
      `data: {"type":"response.created","response":{"id":"resp-${index}"}}\n\n`,
      `data: {"type":"response.output_text.done","item_id":"text-${index}","text":"local success"}\n\n`,
      `data: {"type":"response.completed","response":{"id":"resp-${index}","status":"completed"}}\n\n`,
    ] })));
    const input = liveInput();
    const environment = { OPENAI_API_KEY: secret, OPENAI_BASE_URL: "ignored-untrusted-endpoint" };
    const source = new SafeCredentialProvider({ env: environment });
    const resolve = vi.spyOn(source, "resolve");
    const createOpenAiStreamClient = vi.fn((credentials: CredentialProvider) => new OpenAiResponsesSdkClient({ baseUrl: server!.baseUrl, credentialProvider: credentials }));
    const runtime = await createProviderRuntime({ ...input, environment, overrides: { credentialProvider: source, createOpenAiStreamClient } });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(server.requests).toHaveLength(0);
    const request = await modelRequest(runtime);
    environment.OPENAI_API_KEY = "sk-dummy-rotation-one";
    expect(await events(runtime, request)).toContainEqual({ type: "output_text.done", providerItemId: "text-1", text: "local success" });
    environment.OPENAI_API_KEY = "sk-dummy-rotation-two";
    expect(await events(runtime, request)).toContainEqual({ type: "response.completed", responseId: "resp-2" });
    expect(resolve).toHaveBeenCalledTimes(3);
    environment.OPENAI_API_KEY = "";
    await expectFailure(events(runtime, request), { kind: "protocol", code: "credential_missing", requestId: null });
    expect(resolve).toHaveBeenCalledTimes(4);
    expect(server.requests).toHaveLength(2);
    expect(inspect(runtime)).not.toContain(secret);
    expect(createOpenAiStreamClient).toHaveBeenCalledTimes(1);
    expect(server.requests.map((request) => request.headers.authorization)).toEqual(["Bearer sk-dummy-rotation-one", "Bearer sk-dummy-rotation-two"]);
    for (const captured of server.requests) {
      const body = JSON.parse(captured.body) as { model: string; tools: { name: string }[]; store: boolean };
      expect(body.model).toBe(runtime.modelName);
      expect(body.store).toBe(false);
      expect(body.tools.map(({ name }) => name)).toEqual(["list_files", "read_file", "read_user_content", "search_text"]);
    }
    assertNoState(input);
  });

  it("passes hosted web_search to a provider selected through resolveModelProvider", async () => {
    const input = runtimeInput({
      model: { provider: "deepseek", id: "deepseek-chat" },
      providers: {
        deepseek: {
          kind: "openai-chat",
          baseUrl: "https://api.deepseek.example/v1",
          credential: { env: "DEEPSEEK_API_KEY" },
          models: [{ id: "deepseek-chat" }],
        },
        tokenlink: {
          kind: "openai-responses",
          baseUrl: "https://tokenlink.woa.com/openapi/v1",
          credential: { env: "TOKENLINK_API_KEY" },
          models: [{ id: "hy4" }],
          webSearch: { mode: "hosted" },
        },
        plain: {
          kind: "openai-responses",
          baseUrl: "https://example.invalid/v1",
          credential: { env: "PLAIN_API_KEY" },
          models: [{ id: "plain-model" }],
        },
      },
    });
    const createOpenAiStreamClient = clientFactory();
    const runtime = await createProviderRuntime({
      ...input,
      allowWebSearch: true,
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient },
    });
    expect(runtime.tools.snapshot().entries.map((entry) => entry.name)).toEqual(expect.arrayContaining(["web_search", "web_fetch"]));

    const tokenlink = await runtime.resolveModelProvider({ provider: "tokenlink", id: "hy4" });
    expect(tokenlink.id).toBe("openai");
    expect(createOpenAiStreamClient.mock.calls[0]?.[1]).toEqual({ hostedWebSearch: true });

    await runtime.resolveModelProvider({ provider: "plain", id: "plain-model" });
    expect(createOpenAiStreamClient.mock.calls[1]?.[1]).toEqual({ hostedWebSearch: false });
  });

  it("builds a provider for a Turn that selects another model", async () => {
    const runtime = await createProviderRuntime({
      ...runtimeInput({ provider: "openai", modelName: "primary-model" }),
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    });
    const alternate = await runtime.resolveModelProvider({ provider: "openai", id: "alternate-model" });
    expect(alternate.id).toBe("openai");
    expect(await alternate.resolveModel("alternate-model")).toMatchObject({ provider: "openai", model: "alternate-model" });

    await expect(runtime.resolveModelProvider({ provider: "nobody", id: "x" }))
      .rejects.toMatchObject({ failure: { code: "provider_unknown" } });
  });

  it("binds a switched provider to its own credential environment variable", async () => {
    server = await startFakeSseServer([{ chunks: [
      `data: {"type":"response.created","response":{"id":"resp-tokenlink"}}\n\n`,
      `data: {"type":"response.output_text.done","item_id":"text-tokenlink","text":"tokenlink ok"}\n\n`,
      `data: {"type":"response.completed","response":{"id":"resp-tokenlink","status":"completed"}}\n\n`,
    ] }]);
    const deepseekKey = "sk-deepseek-fixture";
    const tokenlinkKey = "sk-tokenlink-fixture";
    const runtime = await createProviderRuntime({
      ...runtimeInput({
        model: { provider: "deepseek", id: "deepseek-flash" },
        providers: {
          deepseek: {
            kind: "openai-chat", baseUrl: "https://api.deepseek.example/v1",
            credential: { env: "DEEPSEEK_API_KEY" }, models: [{ id: "deepseek-flash" }],
          },
          tokenlink: {
            kind: "openai-responses", baseUrl: server!.baseUrl,
            credential: { env: "TOKENLINK_API_KEY" }, models: [{ id: "hy4" }],
          },
        },
      }),
      environment: { DEEPSEEK_API_KEY: deepseekKey, TOKENLINK_API_KEY: tokenlinkKey },
    });
    const alternate = await runtime.resolveModelProvider({ provider: "tokenlink", id: "hy4" });
    expect(await alternate.resolveModel("hy4")).toMatchObject({ model: "hy4" });

    const base = requestFixture();
    const router = runtime.tools.snapshot();
    const request = createModelRequest({
      ...base,
      snapshot: parseStepSnapshot({
        ...base.snapshot,
        model: { ...base.snapshot.model, ...await alternate.resolveModel("hy4"), parameters: runtime.modelParameters },
        tools: { catalogRevision: router.catalogRevision, visibleSpecsHash: router.visibleSpecsHash, entries: router.entries, visibleSpecs: router.visibleSpecs },
      }, STORED_STEP_SNAPSHOT_LIMITS),
    });

    const collected: ModelStreamEvent[] = [];
    for await (const event of alternate.sample(request, new AbortController().signal)) collected.push(event);

    expect(collected).toContainEqual({ type: "output_text.done", providerItemId: "text-tokenlink", text: "tokenlink ok" });
    expect(server!.requests).toHaveLength(1);
    expect(server!.requests[0]!.headers.authorization).toBe(`Bearer ${tokenlinkKey}`);
    expect(server!.requests[0]!.headers.authorization).not.toContain(deepseekKey);
  });

  it("builds a chat-completions provider for an openai-chat kind", async () => {
    const runtime = await createProviderRuntime({
      ...runtimeInput({
        model: { provider: "gateway", id: "chat-model" },
        providers: { gateway: { kind: "openai-chat", baseUrl: "https://gateway.example/v1", models: [{ id: "chat-model" }] } },
      }),
      overrides: {
        credentialProvider: credentialSource(),
        createOpenAiChatStreamClient: () => ({
          async stream() {
            return { requestId: "req-1", chunks: (async function* () { return; })() };
          },
        }),
      },
    });
    expect(runtime.provider.id).toBe("gateway");
    expect(await runtime.provider.resolveModel("chat-model")).toMatchObject({
      provider: "gateway",
      model: "chat-model",
      opaqueStateCompatibilityKey: "openai-chat:gateway:reasoning-content:v1",
    });
    expect((await runtime.provider.resolveModel("chat-model")).capabilities).toMatchObject({
      toolCalls: true,
      reasoningSummaries: false,
      providerOpaqueState: true,
      structuredOutput: true,
      // Chat completions can carry images; the vendor decides per model.
      imageInput: true,
    });
  });

  it("resolves the model through the configured provider registry", async () => {
    const runtime = await createProviderRuntime({
      ...runtimeInput({
        model: { provider: "openai", id: "gpt-declared" },
        providers: {
          openai: {
            kind: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            models: [{ id: "gpt-declared", capabilities: { imageInput: false } }],
          },
        },
      }),
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    });
    expect(runtime.modelName).toBe("gpt-declared");
    const resolved = await runtime.provider.resolveModel(runtime.modelName);
    // The descriptor narrows the transport preset.
    expect(resolved.capabilities.imageInput).toBe(false);
    expect(resolved.capabilities.toolCalls).toBe(true);
  });

  it("builds a messages provider for an anthropic-messages kind", async () => {
    const runtime = await createProviderRuntime({
      ...runtimeInput({
        model: { provider: "claude", id: "claude-sonnet" },
        providers: { claude: { kind: "anthropic-messages", baseUrl: "https://api.anthropic.com", models: [{ id: "claude-sonnet" }] } },
      }),
      overrides: {
        credentialProvider: credentialSource(),
        createAnthropicMessagesStreamClient: () => ({
          async stream() {
            return { requestId: "req-1", events: (async function* () { return; })() };
          },
        }),
      },
    });
    expect(runtime.provider.id).toBe("claude");
    const resolved = await runtime.provider.resolveModel("claude-sonnet");
    expect(resolved).toMatchObject({
      provider: "claude",
      model: "claude-sonnet",
      opaqueStateCompatibilityKey: "anthropic:messages",
    });
    expect(resolved.capabilities).toMatchObject({ structuredOutput: false, providerOpaqueState: true, imageInput: true });
  });

  it("reports an unknown provider name instead of guessing a transport", async () => {
    const error = await createProviderRuntime({
      ...runtimeInput({ model: { provider: "nobody", id: "x" }, providers: { openai: { kind: "openai-responses", baseUrl: "https://api.openai.com/v1", models: [] } } }),
      overrides: { credentialProvider: credentialSource(), createOpenAiStreamClient: clientFactory() },
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ failure: { kind: "protocol", code: "provider_unknown" } });
  });
});
