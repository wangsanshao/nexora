import { describe, expect, it } from "vitest";

import { ConfigError, configSchema, parseConfigDocument, parseConfigPatch } from "../../../src/application/config/schema.js";

describe("configuration schema", () => {
  it("requires a disk version but excludes it from in-memory patches", () => {
    expect(parseConfigDocument({ schemaVersion: 1, modelParameters: { temperature: 0 } })).toEqual({ modelParameters: { temperature: 0 } });
    for (const value of [{}, { schemaVersion: "1" }, { schemaVersion: null }, { schemaVersion: 0 }]) {
      expect(() => parseConfigDocument(value)).toThrow(ConfigError);
      try { parseConfigDocument(value); } catch (error) { expect((error as ConfigError).code).toBe("CONFIG_INVALID"); }
    }
    // A readable-but-unsupported version is distinguishable from a malformed document.
    for (const value of [{ schemaVersion: 2 }, { schemaVersion: 5 }, { schemaVersion: 99 }]) {
      try { parseConfigDocument(value); expect.fail("configuration should be rejected"); }
      catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect((error as ConfigError).code).toBe("CONFIG_SCHEMA_UNSUPPORTED");
        expect((error as ConfigError).message).toBe("Configuration schemaVersion is not supported.");
      }
    }
    expect(() => parseConfigPatch({ schemaVersion: 1 })).toThrow(ConfigError);
    expect(configSchema).toMatchObject({ required: ["schemaVersion"], additionalProperties: false,
      properties: { schemaVersion: { const: 1 }, modelParameters: { additionalProperties: false } } });
    expect(Object.isFrozen(configSchema)).toBe(true);
  });

  it.each(["apiKey", "credentials", "endpoint", "baseUrl", "mcpServers", "shell", "allowModelNetwork", "unknown"])("rejects secret or unknown field %s without including the value", (key) => {
    try {
      parseConfigPatch({ [key]: "secret-fixture-not-for-diagnostics" });
      expect.fail("configuration should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).message).toBe("Configuration is invalid.");
      expect((error as ConfigError).message).not.toContain(key);
      expect((error as ConfigError).message).not.toContain("secret-fixture");
    }
  });

  it("uses the same strict provider enum on disk, patches, and published schema", () => {
    for (const provider of ["scripted", "openai"] as const) {
      expect(parseConfigDocument({ schemaVersion: 1, provider })).toEqual({ provider });
      expect(parseConfigPatch({ provider })).toEqual({ provider });
    }
    for (const provider of ["", "OpenAI", " openai", "openai\n", "other", null, false, undefined]) {
      expect(() => parseConfigPatch({ provider })).toThrow(ConfigError);
    }
    expect(configSchema).toMatchObject({ properties: { provider: { type: "string", enum: ["scripted", "openai"] } } });
  });

  it("rejects non-JSON objects, accessors, dangerous keys, symbols and undefined leaves", () => {
    const getter = { get modelName(): string { throw new Error("must not run"); } };
    const hidden = Object.defineProperty({}, "modelName", { value: "hidden" });
    for (const value of [[], null, new Date(), Object.create({ modelName: "inherited" }), getter, hidden,
      { [Symbol("secret")]: 1 }, { modelName: undefined }, { modelParameters: { temperature: undefined } },
      JSON.parse('{"__proto__":{}}'), { constructor: "secret" }, { prototype: "secret" }]) {
      expect(() => parseConfigPatch(value)).toThrow(ConfigError);
    }
    expect(parseConfigPatch(Object.assign(Object.create(null) as object, { modelName: "valid" }))).toEqual({ modelName: "valid" });
  });

  it("clones and freezes partial leaves and does not allow arrays in the current schema", () => {
    const source = { modelParameters: { top_p: 0.5 } };
    const patch = parseConfigPatch(source);
    source.modelParameters.top_p = 1;
    expect(patch.modelParameters?.top_p).toBe(0.5);
    expect(Object.isFrozen(patch)).toBe(true);
    expect(Object.isFrozen(patch.modelParameters)).toBe(true);
    for (const field of ["stateDir", "modelName", "modelParameters", "retryPolicy", "contextBudget", "permissionProfile", "approvalMode"]) {
      expect(() => parseConfigPatch({ [field]: [] })).toThrow(ConfigError);
    }
  });

  it("enforces bounded path and model strings including trailing control characters", () => {
    for (const stateDir of ["", "x".repeat(4_097), "a\0b"]) expect(() => parseConfigPatch({ stateDir })).toThrow(ConfigError);
    for (const modelName of ["", "x".repeat(129), "bad\n", "bad\r", "a\0b", "a\u007fb", "a\u0085b"]) {
      expect(() => parseConfigPatch({ modelName })).toThrow(ConfigError);
    }
    expect(parseConfigPatch({ stateDir: "x".repeat(4_096), modelName: "x".repeat(128) })).toBeDefined();
  });

  it.each([
    { modelParameters: { temperature: -0.1 } }, { modelParameters: { temperature: 2.1 } },
    { modelParameters: { top_p: -0.1 } }, { modelParameters: { top_p: 1.1 } },
    { modelParameters: { max_output_tokens: 0 } }, { modelParameters: { max_output_tokens: 1.5 } },
    { modelParameters: { max_output_tokens: 1_048_577 } }, { modelParameters: { temperature: Number.NaN } },
    { modelParameters: { top_p: Infinity } }, { modelParameters: { temperature: "1" } },
    { retryPolicy: { maxAttempts: 0 } }, { retryPolicy: { maxAttempts: 11 } },
    { retryPolicy: { baseDelayMs: -1 } }, { retryPolicy: { baseDelayMs: 0.5 } },
    { retryPolicy: { maxDelayMs: 60_001 } }, { retryPolicy: { jitterRatio: 1.1 } },
    { contextBudget: { contextWindowTokens: 0 } }, { contextBudget: { contextWindowTokens: 1_048_577 } },
    { contextBudget: { reserveOutputTokens: -1 } }, { contextBudget: { compactAtRatio: 0 } },
    { contextBudget: { compactAtRatio: 1.1 } }, { permissionProfile: "root" }, { approvalMode: "auto" },
    { maxSamplingSteps: 0 }, { maxSamplingSteps: -1 }, { maxSamplingSteps: 1.5 },
    { maxSamplingSteps: 1_000_001 }, { maxSamplingSteps: "100" },
  ])("rejects an illegal numeric or enum leaf %#", (patch) => {
    expect(() => parseConfigPatch(patch)).toThrow(ConfigError);
  });

  it("accepts numeric boundaries and enforces cross-field limits when both leaves are present", () => {
    expect(parseConfigPatch({ modelParameters: { temperature: 2, top_p: 0, max_output_tokens: 1_048_576 },
      retryPolicy: { maxAttempts: 10, baseDelayMs: 60_000, maxDelayMs: 60_000, jitterRatio: 0 },
      contextBudget: { contextWindowTokens: 1_048_576, reserveOutputTokens: 1_048_575, compactAtRatio: 1 } })).toBeDefined();
    expect(() => parseConfigPatch({ retryPolicy: { baseDelayMs: 2, maxDelayMs: 1 } })).toThrow(ConfigError);
    expect(() => parseConfigPatch({ contextBudget: { contextWindowTokens: 2, reserveOutputTokens: 2 } })).toThrow(ConfigError);
    expect(parseConfigPatch({ retryPolicy: { baseDelayMs: 60_000 }, contextBudget: { reserveOutputTokens: 1_048_575 } })).toBeDefined();
  });

  it("accepts a positive maxSamplingSteps and publishes it in the schema", () => {
    expect(parseConfigPatch({ maxSamplingSteps: 1 })).toEqual({ maxSamplingSteps: 1 });
    expect(parseConfigPatch({ maxSamplingSteps: 1_000_000 })).toEqual({ maxSamplingSteps: 1_000_000 });
    expect(parseConfigPatch(parseConfigPatch({ maxSamplingSteps: 100 }))).toEqual({ maxSamplingSteps: 100 });
    const properties = (configSchema as unknown as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(properties.maxSamplingSteps).toMatchObject({ type: "integer", minimum: 1, maximum: 1_000_000 });
  });

  it("accepts an MCP block and is idempotent for an already parsed value", () => {
    const parsed = parseConfigPatch({
      mcp: { servers: [{ name: "local", command: "node", args: ["server.js"], env: { TOKEN: "fixture" }, readOnly: true }] },
    });
    expect(parsed.mcp?.servers[0]).toMatchObject({ name: "local", kind: "stdio", readOnly: true, timeoutMs: 30_000 });
    // Layers are re-parsed on every resolve, so the value must survive it.
    expect(parseConfigPatch(parsed)).toEqual(parsed);
    expect(Object.isFrozen(parsed.mcp?.servers[0])).toBe(true);
  });

  it("rejects an MCP block the explicit document parser would refuse", () => {
    for (const mcp of [
      {},
      { servers: [] },
      { servers: "local" },
      { servers: [{ name: "local" }] },
      { servers: [{ name: "local", command: "node", url: "https://example.invalid/mcp" }] },
      { servers: [{ name: "local", command: "node", kind: "http" }] },
      { servers: [{ name: "Remote", command: "node" }] },
      { servers: [{ name: "local", command: "node", env: { TOKEN: 1 } }] },
      { servers: [{ name: "local", url: "http://example.invalid/mcp" }] },
      { servers: [{ name: "local", command: "node" }], extra: true },
    ]) {
      expect(() => parseConfigPatch({ mcp })).toThrow(ConfigError);
    }
  });

  it("publishes the MCP block in the schema it advertises", () => {
    const properties = (configSchema as unknown as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(properties.mcp).toMatchObject({ type: "object", required: ["servers"], additionalProperties: false });
    expect(properties.mcp?.properties).toMatchObject({ servers: { maxItems: 8 } });
    // `timeoutMs` is documented as milliseconds (Codex `tool_timeout_sec` is seconds).
    const timeoutMs = (properties.mcp as { properties: { servers: { items: { properties: { timeoutMs: { description: string } } } } } })
      .properties.servers.items.properties.timeoutMs;
    expect(timeoutMs.description).toContain("milliseconds");
    expect(timeoutMs.description).toContain("tool_timeout_sec");
  });

  it("accepts a provider registry and a model selection, and re-parses them", () => {
    const parsed = parseConfigPatch({
      model: { provider: "deepseek", id: "deepseek-chat" },
      providers: {
        deepseek: {
          kind: "openai-chat",
          baseUrl: "https://api.deepseek.com/v1",
          credential: { env: "DEEPSEEK_API_KEY" },
          models: [{ id: "deepseek-chat", contextWindowTokens: 65_536, capabilities: { imageInput: false } }],
          discovery: { enabled: false },
        },
        local: { kind: "openai-chat", baseUrl: "http://127.0.0.1:11434/v1", models: [] },
      },
    });
    expect(parsed.model).toEqual({ provider: "deepseek", id: "deepseek-chat" });
    expect(parsed.providers?.deepseek?.models[0]).toMatchObject({ id: "deepseek-chat", contextWindowTokens: 65_536 });
    // The resolver re-parses every layer, so a parsed value must survive.
    expect(parseConfigPatch(parsed)).toEqual(parsed);
    expect(Object.isFrozen(parsed.providers)).toBe(true);
  });

  it("accepts hosted webSearch only on openai-responses providers", () => {
    const parsed = parseConfigPatch({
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
    expect(parsed.providers?.tokenlink?.webSearch).toEqual({ mode: "hosted" });
    expect(parseConfigPatch(parsed)).toEqual(parsed);
    expect(Object.isFrozen(parsed.providers?.tokenlink?.webSearch)).toBe(true);
    expect(configSchema).toMatchObject({
      properties: {
        providers: {
          properties: {
            webSearch: {
              oneOf: [
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["mode"],
                  properties: { mode: { type: "string", enum: ["hosted"] } },
                },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["mode", "backend"],
                  properties: {
                    mode: { type: "string", enum: ["active"] },
                    backend: { type: "string", enum: ["deepseek", "kimi", "glm", "stepfun", "wsa"] },
                    baseUrl: { type: "string", maxLength: 2_048 },
                    searchEngine: {
                      type: "string",
                      enum: ["search_std", "search_pro", "search_pro_sogou", "search_pro_quark"],
                    },
                    category: {
                      type: "string",
                      enum: ["programming", "research", "gov", "business"],
                    },
                  },
                },
              ],
            },
          },
        },
      },
    });

    const base = { baseUrl: "https://example.invalid/v1", models: [] };
    for (const provider of [
      { ...base, kind: "openai-chat", webSearch: { mode: "hosted" } },
      { ...base, kind: "anthropic-messages", webSearch: { mode: "hosted" } },
      { ...base, kind: "openai-responses", webSearch: { mode: "local" } },
      { ...base, kind: "openai-responses", webSearch: { mode: "hosted", extra: true } },
      { ...base, kind: "openai-responses", webSearch: {} },
      { ...base, kind: "openai-responses", webSearch: "hosted" },
      { ...base, kind: "openai-responses", webSearch: null },
    ]) {
      expect(() => parseConfigPatch({ providers: { tokenlink: provider } })).toThrow(ConfigError);
    }
  });

  it("accepts the MiniMax hosted Responses provider config with MINIMAX_API_KEY", () => {
    const parsed = parseConfigPatch({
      allowWebSearch: true,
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
    expect(parsed.allowWebSearch).toBe(true);
    expect(parsed.model).toEqual({ provider: "minimax", id: "MiniMax-M2.1" });
    expect(parsed.providers?.minimax).toMatchObject({
      kind: "openai-responses",
      baseUrl: "https://api.minimax.cn/v1",
      credential: { env: "MINIMAX_API_KEY" },
      models: [{ id: "MiniMax-M2.1" }],
      webSearch: { mode: "hosted" },
    });
    expect(parseConfigPatch(parsed)).toEqual(parsed);
  });

  it("accepts active webSearch with a reserved backend and optional baseUrl", () => {
    const parsed = parseConfigPatch({
      providers: {
        deepseek: {
          kind: "openai-chat",
          baseUrl: "https://api.deepseek.com/v1",
          models: [{ id: "deepseek-chat" }],
          webSearch: { mode: "active", backend: "deepseek" },
        },
        moonshot: {
          kind: "openai-chat",
          baseUrl: "https://api.moonshot.cn/v1",
          models: [{ id: "kimi-k2" }],
          webSearch: { mode: "active", backend: "kimi", baseUrl: "https://api.moonshot.cn/web" },
        },
        "local-kimi": {
          kind: "openai-chat",
          baseUrl: "http://127.0.0.1:11434/v1",
          models: [],
          webSearch: { mode: "active", backend: "kimi", baseUrl: "http://127.0.0.1:9000/" },
        },
        zhipu: {
          kind: "openai-chat",
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          models: [{ id: "glm-4.6" }],
          webSearch: {
            mode: "active",
            backend: "glm",
            baseUrl: "https://api.z.ai/api/paas/v4",
            searchEngine: "search_pro_quark",
          },
        },
        stepfun: {
          kind: "openai-chat",
          baseUrl: "https://api.stepfun.com/v1",
          models: [{ id: "step-2" }],
          webSearch: {
            mode: "active",
            backend: "stepfun",
            baseUrl: "https://api.stepfun.com/v1",
            category: "programming",
          },
        },
      },
    });
    expect(parsed.providers?.deepseek?.webSearch).toEqual({ mode: "active", backend: "deepseek" });
    expect(parsed.providers?.moonshot?.webSearch).toEqual({
      mode: "active",
      backend: "kimi",
      baseUrl: "https://api.moonshot.cn/web",
    });
    expect(parsed.providers?.["local-kimi"]?.webSearch).toEqual({
      mode: "active",
      backend: "kimi",
      baseUrl: "http://127.0.0.1:9000/",
    });
    expect(parsed.providers?.zhipu?.webSearch).toEqual({
      mode: "active",
      backend: "glm",
      baseUrl: "https://api.z.ai/api/paas/v4",
      searchEngine: "search_pro_quark",
    });
    expect(parsed.providers?.stepfun?.webSearch).toEqual({
      mode: "active",
      backend: "stepfun",
      baseUrl: "https://api.stepfun.com/v1",
      category: "programming",
    });
    expect(parseConfigPatch(parsed)).toEqual(parsed);
    expect(Object.isFrozen(parsed.providers?.moonshot?.webSearch)).toBe(true);
    expect(Object.isFrozen(parsed.providers?.zhipu?.webSearch)).toBe(true);
  });

  it("accepts every documented GLM searchEngine value", () => {
    for (const searchEngine of ["search_std", "search_pro", "search_pro_sogou", "search_pro_quark"]) {
      const parsed = parseConfigPatch({
        providers: {
          zhipu: {
            kind: "openai-chat",
            baseUrl: "https://open.bigmodel.cn/api/paas/v4",
            models: [],
            webSearch: { mode: "active", backend: "glm", searchEngine },
          },
        },
      });
      expect(parsed.providers?.zhipu?.webSearch).toEqual({ mode: "active", backend: "glm", searchEngine });
      expect(parseConfigPatch(parsed)).toEqual(parsed);
    }
  });

  it("accepts every documented StepFun category value", () => {
    for (const category of ["programming", "research", "gov", "business"]) {
      const parsed = parseConfigPatch({
        providers: {
          stepfun: {
            kind: "openai-chat",
            baseUrl: "https://api.stepfun.com/v1",
            models: [],
            webSearch: { mode: "active", backend: "stepfun", category },
          },
        },
      });
      expect(parsed.providers?.stepfun?.webSearch).toEqual({ mode: "active", backend: "stepfun", category });
      expect(parseConfigPatch(parsed)).toEqual(parsed);
    }
  });

  it("rejects invalid active webSearch mode, backend, baseUrl, and unknown fields", () => {
    const base = { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [] };
    for (const webSearch of [
      { mode: "active" },
      { mode: "active", backend: "unknown" },
      { mode: "active", backend: "Kimi" },
      { mode: "active", backend: 1 },
      { mode: "active", backend: "kimi", extra: true },
      { mode: "active", backend: "kimi", baseUrl: "ftp://example.invalid/" },
      { mode: "active", backend: "kimi", baseUrl: "https://user:pass@example.invalid/" },
      { mode: "active", backend: "kimi", baseUrl: "https://example.invalid/?q=1" },
      { mode: "active", backend: "kimi", baseUrl: "https://example.invalid/#hash" },
      { mode: "active", backend: "kimi", baseUrl: "http://example.invalid/" },
      { mode: "active", backend: "kimi", baseUrl: "" },
      { mode: "active", backend: "kimi", baseUrl: null },
      { mode: "active", backend: "glm", searchEngine: "search_unknown" },
      { mode: "active", backend: "glm", searchEngine: "SEARCH_STD" },
      { mode: "active", backend: "glm", searchEngine: 1 },
      { mode: "active", backend: "glm", searchEngine: null },
      { mode: "active", backend: "glm", searchEngine: "search_std", extra: true },
      { mode: "active", backend: "stepfun", category: "programming", extra: true },
      { mode: "active", backend: "stepfun", category: "unknown" },
      { mode: "active", backend: "stepfun", category: "PROGRAMMING" },
      { mode: "active", backend: "stepfun", category: 1 },
      { mode: "active", backend: "stepfun", category: null },
      { mode: "hosted", backend: "deepseek" },
      { mode: "hosted", searchEngine: "search_std" },
      { mode: "hosted", category: "programming" },
    ]) {
      expect(() => parseConfigPatch({ providers: { p: { ...base, webSearch } } })).toThrow(ConfigError);
    }
  });

  it("keeps legacy deepseek provider configs without webSearch valid", () => {
    const parsed = parseConfigPatch({
      model: { provider: "deepseek", id: "deepseek-chat" },
      providers: {
        deepseek: {
          kind: "openai-chat",
          baseUrl: "https://api.deepseek.com/v1",
          credential: { env: "DEEPSEEK_API_KEY" },
          models: [{ id: "deepseek-chat" }],
        },
      },
    });
    expect(parsed.providers?.deepseek?.webSearch).toBeUndefined();
    expect(parseConfigPatch(parsed)).toEqual(parsed);
  });

  it("rejects provider documents that cannot be executed safely", () => {
    for (const providers of [
      {},
      { "1bad": { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [] } },
      { Remote: { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [] } },
      { p: { kind: "unknown-kind", baseUrl: "https://example.invalid/v1", models: [] } },
      { p: { kind: "openai-chat", baseUrl: "http://example.invalid/v1", models: [] } },
      { p: { kind: "openai-chat", baseUrl: "https://user:pass@example.invalid/v1", models: [] } },
      { p: { kind: "openai-chat", baseUrl: "https://example.invalid/v1?x=1", models: [] } },
      { p: { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [], extra: true } },
      { p: { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [{ id: "m", contextWindowTokens: 0 }] } },
      { p: { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [{ id: "m", capabilities: { unknown: true } }] } },
      { p: { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [], credential: {} } },
      { p: { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [], discovery: {} } },
    ]) {
      expect(() => parseConfigPatch({ providers })).toThrow(ConfigError);
    }
    for (const model of [{}, { provider: "openai" }, { provider: "OpenAI", id: "x" }, { provider: "openai", id: "" }, { provider: "openai", id: "x", extra: 1 }]) {
      expect(() => parseConfigPatch({ model })).toThrow(ConfigError);
    }
  });

  it("accepts a footer status line and rejects unknown or repeated items", () => {
    const parsed = parseConfigPatch({ tui: { statusLine: ["model", "context-used", "used-tokens"] } });
    expect(parsed.tui?.statusLine).toEqual(["model", "context-used", "used-tokens"]);
    expect(parseConfigPatch(parsed)).toEqual(parsed);

    for (const tui of [
      { statusLine: [] },
      { statusLine: ["model", "model"] },
      { statusLine: ["totally-bogus-item"] },
      { statusLine: ["model"], extra: true },
      { statusLine: "model" },
    ]) {
      expect(() => parseConfigPatch({ tui })).toThrow(ConfigError);
    }
  });

  it("accepts tui.updateCheck as an optional boolean and keeps it absent by default", () => {
    expect(parseConfigPatch({ tui: {} }).tui).toEqual({});
    expect(parseConfigPatch({ tui: { updateCheck: true } }).tui).toEqual({ updateCheck: true });
    const parsed = parseConfigPatch({ tui: { updateCheck: false, alternateScreen: false } });
    expect(parsed.tui).toEqual({ updateCheck: false, alternateScreen: false });
    expect(parseConfigPatch(parsed)).toEqual(parsed);
    expect(configSchema).toMatchObject({
      properties: { tui: { properties: { updateCheck: { type: "boolean" } } } },
    });
    for (const updateCheck of ["false", 0, null, {}, []]) {
      expect(() => parseConfigPatch({ tui: { updateCheck } })).toThrow(ConfigError);
    }
  });
});
