import { describe, expect, it } from "vitest";

import { resolveWebSearchRoute } from "../../../src/application/web/web-search-route.js";
import type { ProviderRegistry } from "../../../src/application/model/provider-registry.js";

describe("resolveWebSearchRoute", () => {
  it("keeps legacy deepseek on the active DeepSeek backend", () => {
    expect(resolveWebSearchRoute({ provider: "deepseek" })).toEqual({
      kind: "active",
      provider: "deepseek",
      backend: "deepseek",
      credentialEnv: "DEEPSEEK_API_KEY",
    });
  });

  it("uses the deepseek provider's configured credential env", () => {
    const providers: ProviderRegistry = {
      deepseek: {
        kind: "openai-chat",
        baseUrl: "https://api.deepseek.com/v1",
        credential: { env: "CUSTOM_DEEPSEEK_KEY" },
        models: [],
      },
    };
    expect(resolveWebSearchRoute({ provider: "deepseek", providers })).toEqual({
      kind: "active",
      provider: "deepseek",
      backend: "deepseek",
      credentialEnv: "CUSTOM_DEEPSEEK_KEY",
    });
  });

  it("resolves an explicit active backend with an optional baseUrl and provider credential", () => {
    const providers: ProviderRegistry = {
      moonshot: {
        kind: "openai-chat",
        baseUrl: "https://api.moonshot.cn/v1",
        credential: { env: "MOONSHOT_KEY" },
        models: [],
        webSearch: { mode: "active", backend: "kimi", baseUrl: "https://search.moonshot.cn/v1" },
      },
    };
    expect(resolveWebSearchRoute({ provider: "moonshot", providers })).toEqual({
      kind: "active",
      provider: "moonshot",
      backend: "kimi",
      baseUrl: "https://search.moonshot.cn/v1",
      credentialEnv: "MOONSHOT_KEY",
    });
  });

  it("defaults the active credential env to <NAME>_API_KEY for a provider without credential config", () => {
    const providers: ProviderRegistry = {
      zhipu: {
        kind: "openai-chat",
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        models: [],
        webSearch: { mode: "active", backend: "glm" },
      },
    };
    expect(resolveWebSearchRoute({ provider: "zhipu", providers })).toEqual({
      kind: "active",
      provider: "zhipu",
      backend: "glm",
      credentialEnv: "ZHIPU_API_KEY",
    });
  });

  it("passes GLM searchEngine and baseUrl through the active route", () => {
    const providers: ProviderRegistry = {
      zhipu: {
        kind: "openai-chat",
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        models: [],
        webSearch: {
          mode: "active",
          backend: "glm",
          baseUrl: "https://api.z.ai/api/paas/v4",
          searchEngine: "search_pro",
        },
      },
    };
    expect(resolveWebSearchRoute({ provider: "zhipu", providers })).toEqual({
      kind: "active",
      provider: "zhipu",
      backend: "glm",
      baseUrl: "https://api.z.ai/api/paas/v4",
      searchEngine: "search_pro",
      credentialEnv: "ZHIPU_API_KEY",
    });
  });

  it("passes StepFun category and baseUrl through the active route", () => {
    const providers: ProviderRegistry = {
      stepfun: {
        kind: "openai-chat",
        baseUrl: "https://api.stepfun.com/v1",
        credential: { env: "STEP_API_KEY" },
        models: [],
        webSearch: {
          mode: "active",
          backend: "stepfun",
          baseUrl: "https://api.stepfun.com",
          category: "research",
        },
      },
    };
    expect(resolveWebSearchRoute({ provider: "stepfun", providers })).toEqual({
      kind: "active",
      provider: "stepfun",
      backend: "stepfun",
      baseUrl: "https://api.stepfun.com",
      category: "research",
      credentialEnv: "STEP_API_KEY",
    });
  });

  it("prefers an explicit active config over the legacy deepseek default", () => {
    const providers: ProviderRegistry = {
      deepseek: {
        kind: "openai-chat",
        baseUrl: "https://api.deepseek.com/v1",
        models: [],
        webSearch: { mode: "active", backend: "deepseek", baseUrl: "https://search.deepseek.example" },
      },
    };
    expect(resolveWebSearchRoute({ provider: "deepseek", providers })).toEqual({
      kind: "active",
      provider: "deepseek",
      backend: "deepseek",
      baseUrl: "https://search.deepseek.example",
      credentialEnv: "DEEPSEEK_API_KEY",
    });
  });

  it("routes a hosted openai-responses provider to hosted", () => {
    const providers: ProviderRegistry = {
      tokenlink: {
        kind: "openai-responses",
        baseUrl: "https://tokenlink.woa.com/openapi/v1",
        models: [],
        webSearch: { mode: "hosted" },
      },
    };
    expect(resolveWebSearchRoute({ provider: "tokenlink", providers })).toEqual({ kind: "hosted" });
  });

  it("uses an already resolved target when supplied", () => {
    expect(resolveWebSearchRoute({
      provider: "tokenlink",
      target: {
        kind: "openai-responses",
        credential: { env: "TOKENLINK_API_KEY", keychain: "nexora:tokenlink" },
        webSearch: { mode: "hosted" },
      },
    })).toEqual({ kind: "hosted" });
  });

  it("reports hosted on a non-responses transport as unavailable", () => {
    expect(resolveWebSearchRoute({
      provider: "tokenlink",
      target: {
        kind: "openai-chat",
        credential: { env: "TOKENLINK_API_KEY", keychain: "nexora:tokenlink" },
        webSearch: { mode: "hosted" },
      },
    })).toEqual({ kind: "unavailable", reason: "hosted_requires_openai_responses" });
  });

  it("reports a provider without webSearch config as unavailable", () => {
    expect(resolveWebSearchRoute({
      provider: "openai",
      target: {
        kind: "openai-responses",
        credential: { env: "OPENAI_API_KEY", keychain: "nexora:openai" },
      },
    })).toEqual({ kind: "unavailable", reason: "no_web_search_config" });
  });
});
