import { describe, expect, it } from "vitest";

import {
  ProviderRegistryError,
  builtinProviders,
  providerKindCapabilities,
  resolveProviderTarget,
  summarizeProviderRegistry,
  type ProviderRegistry,
} from "../../../src/application/model/provider-registry.js";

function registry(): ProviderRegistry {
  return {
    openai: {
      kind: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      models: [{ id: "gpt-5.1", contextWindowTokens: 400_000, maxOutputTokens: 128_000 }],
    },
    deepseek: {
      kind: "openai-chat",
      baseUrl: "https://api.deepseek.com/v1",
      credential: { env: "DEEPSEEK_KEY", keychain: "nexora:deepseek" },
      models: [{ id: "deepseek-chat", capabilities: { imageInput: false } }],
    },
    local: { kind: "openai-chat", baseUrl: "http://127.0.0.1:11434/v1", models: [] },
  };
}

describe("provider registry", () => {
  it("resolves a declared model with its budget and the transport's capabilities", () => {
    const target = resolveProviderTarget(registry(), { provider: "openai", model: "gpt-5.1" });
    expect(target).toEqual({
      provider: "openai",
      kind: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-5.1",
      capabilities: providerKindCapabilities["openai-responses"],
      credential: { env: "OPENAI_API_KEY", keychain: "nexora:openai" },
      contextWindowTokens: 400_000,
      maxOutputTokens: 128_000,
    });
    expect(Object.isFrozen(target)).toBe(true);
  });

  it("resolves an undeclared model with the kind's defaults and no budget", () => {
    const target = resolveProviderTarget(registry(), { provider: "openai", model: "something-new" });
    expect(target.contextWindowTokens).toBeNull();
    expect(target.capabilities).toEqual(providerKindCapabilities["openai-responses"]);
  });

  it("derives credential references from the provider name", () => {
    expect(resolveProviderTarget(registry(), { provider: "deepseek", model: "x" }).credential)
      .toEqual({ env: "DEEPSEEK_KEY", keychain: "nexora:deepseek" });
    expect(resolveProviderTarget(registry(), { provider: "local", model: "x" }).credential)
      .toEqual({ env: "LOCAL_API_KEY", keychain: "nexora:local" });
  });

  it("rejects an unknown provider and a capability the transport cannot deliver", () => {
    expect(() => resolveProviderTarget(registry(), { provider: "missing", model: "x" }))
      .toThrow(expect.objectContaining({ code: "provider_unknown" }));

    // Reasoning summaries cannot be carried by chat completions at all.
    const widening: ProviderRegistry = {
      chat: { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [{ id: "m", capabilities: { reasoningSummaries: true } }] },
    };
    expect(() => resolveProviderTarget(widening, { provider: "chat", model: "m" }))
      .toThrow(ProviderRegistryError);

    // A vendor that supports images narrows nothing; one that does not says so.
    const imageCapable = resolveProviderTarget(registry(), { provider: "local", model: "m" });
    expect(imageCapable.capabilities.imageInput).toBe(true);
    const textOnly = resolveProviderTarget(registry(), { provider: "deepseek", model: "deepseek-chat" });
    expect(textOnly.capabilities.imageInput).toBe(false);
  });

  it("passes hosted webSearch through resolution and prints it in the summary", () => {
    const hosted: ProviderRegistry = {
      tokenlink: {
        kind: "openai-responses",
        baseUrl: "https://tokenlink.woa.com/openapi/v1",
        models: [{ id: "hy4" }],
        webSearch: { mode: "hosted" },
      },
    };
    expect(resolveProviderTarget(hosted, { provider: "tokenlink", model: "hy4" })).toMatchObject({
      webSearch: { mode: "hosted" },
    });
    expect(summarizeProviderRegistry(hosted)).toEqual([
      expect.objectContaining({ name: "tokenlink", webSearch: { mode: "hosted" } }),
    ]);
    expect(resolveProviderTarget(registry(), { provider: "openai", model: "gpt-5.1" })).not.toHaveProperty("webSearch");
  });

  it("passes active webSearch through resolution and hides its baseUrl from summaries", () => {
    const active: ProviderRegistry = {
      moonshot: {
        kind: "openai-chat",
        baseUrl: "https://api.moonshot.cn/v1",
        credential: { env: "MOONSHOT_KEY" },
        models: [{ id: "kimi-k2" }],
        webSearch: { mode: "active", backend: "kimi", baseUrl: "https://search.moonshot.cn/v1" },
      },
    };
    const target = resolveProviderTarget(active, { provider: "moonshot", model: "kimi-k2" });
    expect(target.webSearch).toEqual({
      mode: "active",
      backend: "kimi",
      baseUrl: "https://search.moonshot.cn/v1",
    });
    expect(target.credential.env).toBe("MOONSHOT_KEY");
    const summary = summarizeProviderRegistry(active);
    expect(summary).toEqual([
      expect.objectContaining({ name: "moonshot", webSearch: { mode: "active", backend: "kimi" } }),
    ]);
    expect(JSON.stringify(summary)).not.toContain("search.moonshot.cn");
  });

  it("passes GLM searchEngine through resolution and summary without leaking baseUrl", () => {
    const active: ProviderRegistry = {
      zhipu: {
        kind: "openai-chat",
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        credential: { env: "ZHIPU_API_KEY" },
        models: [{ id: "glm-4.6" }],
        webSearch: {
          mode: "active",
          backend: "glm",
          baseUrl: "https://api.z.ai/api/paas/v4",
          searchEngine: "search_pro_sogou",
        },
      },
    };
    const target = resolveProviderTarget(active, { provider: "zhipu", model: "glm-4.6" });
    expect(target.webSearch).toEqual({
      mode: "active",
      backend: "glm",
      baseUrl: "https://api.z.ai/api/paas/v4",
      searchEngine: "search_pro_sogou",
    });
    const summary = summarizeProviderRegistry(active);
    expect(summary).toEqual([
      expect.objectContaining({
        name: "zhipu",
        webSearch: { mode: "active", backend: "glm", searchEngine: "search_pro_sogou" },
      }),
    ]);
    expect(JSON.stringify(summary)).not.toContain("api.z.ai");
  });

  it("passes StepFun category through resolution and summary without leaking baseUrl", () => {
    const active: ProviderRegistry = {
      stepfun: {
        kind: "openai-chat",
        baseUrl: "https://api.stepfun.com/v1",
        credential: { env: "STEP_API_KEY" },
        models: [{ id: "step-2" }],
        webSearch: {
          mode: "active",
          backend: "stepfun",
          baseUrl: "https://api.stepfun.com",
          category: "business",
        },
      },
    };
    const target = resolveProviderTarget(active, { provider: "stepfun", model: "step-2" });
    expect(target.webSearch).toEqual({
      mode: "active",
      backend: "stepfun",
      baseUrl: "https://api.stepfun.com",
      category: "business",
    });
    const summary = summarizeProviderRegistry(active);
    expect(summary).toEqual([
      expect.objectContaining({
        name: "stepfun",
        webSearch: { mode: "active", backend: "stepfun", category: "business" },
      }),
    ]);
    expect(JSON.stringify(summary)).not.toContain("api.stepfun.com");
  });

  it("falls back to the built-in OpenAI entry and never prints base URLs", () => {
    const target = resolveProviderTarget(builtinProviders, { provider: "openai", model: "gpt-5.1" });
    expect(target.kind).toBe("openai-responses");
    expect(target.baseUrl).toBe("https://api.openai.com/v1");

    const summary = JSON.stringify(summarizeProviderRegistry(registry()));
    expect(summary).toContain("openai-chat");
    expect(summary).not.toContain("api.deepseek.com");
    expect(summary).not.toContain("127.0.0.1");
  });
});
