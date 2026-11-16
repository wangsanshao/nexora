import { describe, expect, it } from "vitest";

import { createDefaultConfig, resolveConfig } from "../../../src/application/config/resolver.js";
import {
  ConfigError,
  parseConfigDocument,
  parseConfigPatch,
  reasoningEfforts,
  reasoningSummaryModes,
  serviceTiers,
  textVerbosityLevels,
  type ConfigPatch,
} from "../../../src/application/config/schema.js";
import type { ProviderRegistry } from "../../../src/application/model/provider-registry.js";
import { configFailureMessage } from "../../../src/cli/configuration.js";

const secret = "secret-fixture-not-for-diagnostics";
const defaults = createDefaultConfig({ stateDir: "/tmp/nexora-model-params-test" });

const providers: ProviderRegistry = {
  vendor: { kind: "openai-chat", baseUrl: "https://chat.example.test/v1", models: [{ id: "m" }] },
  claude: { kind: "anthropic-messages", baseUrl: "https://messages.example.test/v1", models: [{ id: "m" }] },
  plain: {
    kind: "openai-responses",
    baseUrl: "https://responses.example.test/v1",
    models: [{ id: "m" }, { id: "no-summary", capabilities: { reasoningSummaries: false } }],
  },
};

function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    if (error instanceof ConfigError) return error.code;
    throw error;
  }
  return undefined;
}

function errorOf(action: () => unknown): ConfigError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected a ConfigError");
}

function user(patch: Record<string, unknown>, extra: Partial<ConfigPatch> = {}) {
  return resolveConfig({ defaults, user: parseConfigPatch({ ...patch, ...extra }) });
}

describe("Codex model-parameter aliases", () => {
  it("folds each alias into its canonical modelParameters field", () => {
    expect(parseConfigPatch({ model_reasoning_effort: "medium" })).toEqual({ modelParameters: { reasoning: { effort: "medium" } } });
    expect(parseConfigPatch({ model_reasoning_summary: "concise" })).toEqual({ modelParameters: { reasoning: { summary: "concise" } } });
    expect(parseConfigPatch({ model_verbosity: "low" })).toEqual({ modelParameters: { text: { verbosity: "low" } } });
    expect(parseConfigPatch({ service_tier: "flex" })).toEqual({ modelParameters: { service_tier: "flex" } });
    expect(parseConfigPatch({
      model_reasoning_effort: "high", model_reasoning_summary: "none", model_verbosity: "high", service_tier: "priority",
      modelParameters: { temperature: 0.2 },
    })).toEqual({
      modelParameters: { temperature: 0.2, reasoning: { effort: "high", summary: "none" }, text: { verbosity: "high" }, service_tier: "priority" },
    });
  });

  it("accepts every Codex value and nothing else", () => {
    for (const value of reasoningEfforts) expect(parseConfigPatch({ model_reasoning_effort: value }).modelParameters?.reasoning?.effort).toBe(value);
    for (const value of reasoningSummaryModes) expect(parseConfigPatch({ model_reasoning_summary: value }).modelParameters?.reasoning?.summary).toBe(value);
    for (const value of textVerbosityLevels) expect(parseConfigPatch({ model_verbosity: value }).modelParameters?.text?.verbosity).toBe(value);
    for (const value of serviceTiers) expect(parseConfigPatch({ service_tier: value }).modelParameters?.service_tier).toBe(value);
    expect([...reasoningEfforts]).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    expect([...reasoningSummaryModes]).toEqual(["auto", "concise", "detailed", "none"]);
    // Codex's free-form `Custom` effort and the legacy `fast` tier are not supported (待核).
    for (const key of ["model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "service_tier"]) {
      for (const value of ["", "MEDIUM", "fast", secret, 1, null, true, ["low"], {}]) {
        const error = errorOf(() => parseConfigPatch({ [key]: value }));
        expect(error.code, `${key}=${JSON.stringify(value)}`).toBe("CONFIG_INVALID");
        expect(error.message).not.toContain(secret);
      }
    }
  });

  it("accepts the canonical nested spelling and rejects unknown nested keys", () => {
    expect(parseConfigPatch({ modelParameters: { reasoning: { effort: "low", summary: "auto" }, text: { verbosity: "medium" } } }))
      .toEqual({ modelParameters: { reasoning: { effort: "low", summary: "auto" }, text: { verbosity: "medium" } } });
    for (const modelParameters of [
      { reasoning: { budget: 1 } }, { text: { format: "json" } }, { reasoning: "high" }, { reasoning: { effort: "ludicrous" } },
      { service_tier: "scale" }, { seed: 1 },
    ]) {
      expect(codeOf(() => parseConfigPatch({ modelParameters }))).toBe("CONFIG_INVALID");
    }
  });

  it("lets an alias and its canonical field agree, and rejects disagreement", () => {
    const agree = parseConfigPatch({ model_reasoning_effort: "low", modelParameters: { reasoning: { effort: "low" } } });
    expect(agree).toEqual({ modelParameters: { reasoning: { effort: "low" } } });
    expect(parseConfigPatch({ service_tier: "flex", modelParameters: { service_tier: "flex" } })).toEqual({ modelParameters: { service_tier: "flex" } });
    for (const [alias, canonical] of [
      [{ model_reasoning_effort: "low" }, { reasoning: { effort: "high" } }],
      [{ model_reasoning_summary: "auto" }, { reasoning: { summary: "none" } }],
      [{ model_verbosity: "low" }, { text: { verbosity: "high" } }],
      [{ service_tier: "flex" }, { service_tier: "priority" }],
    ] as const) {
      expect(codeOf(() => parseConfigPatch({ ...alias, modelParameters: canonical }))).toBe("CONFIG_INVALID");
    }
  });

  it("folds identically from a schemaVersion 4 document and is idempotent", () => {
    const patch = parseConfigDocument({
      schemaVersion: 4, model_reasoning_effort: "xhigh", model_verbosity: "low", model_auto_compact_token_limit: 5_000,
    });
    expect(patch).toEqual({
      modelParameters: { reasoning: { effort: "xhigh" }, text: { verbosity: "low" } },
      contextBudget: { compactAtTokens: 5_000 },
    });
    expect(parseConfigPatch(patch)).toEqual(patch);
    expect(parseConfigDocument({ schemaVersion: 3, model_verbosity: "low" })).toEqual({ modelParameters: { text: { verbosity: "low" } } });
  });
});

describe("Codex compaction aliases", () => {
  it("maps the token limit to compactAtTokens and the percent to compactAtRatio without needing the window", () => {
    expect(parseConfigPatch({ model_auto_compact_token_limit: 90_000 })).toEqual({ contextBudget: { compactAtTokens: 90_000 } });
    expect(parseConfigPatch({ model_post_turn_compact_threshold_percent: 75 })).toEqual({ contextBudget: { compactAtRatio: 0.75 } });
    expect(parseConfigPatch({ model_post_turn_compact_threshold_percent: 100 })).toEqual({ contextBudget: { compactAtRatio: 1 } });
    expect(parseConfigPatch({ model_post_turn_compact_threshold_percent: 1 })).toEqual({ contextBudget: { compactAtRatio: 0.01 } });
    expect(parseConfigPatch({ model_auto_compact_token_limit: 1 })).toEqual({ contextBudget: { compactAtTokens: 1 } });
    expect(parseConfigPatch({ model_auto_compact_token_limit: 1_048_576 })).toEqual({ contextBudget: { compactAtTokens: 1_048_576 } });
    // Every integer percent survives the ratio round trip exactly.
    for (let percent = 1; percent <= 100; percent += 1) {
      expect(parseConfigPatch({ model_post_turn_compact_threshold_percent: percent, contextBudget: { compactAtRatio: percent / 100 } }))
        .toEqual({ contextBudget: { compactAtRatio: percent / 100 } });
    }
  });

  it("merges with the window alias in the same layer", () => {
    expect(parseConfigPatch({ model_context_window: 200_000, model_auto_compact_token_limit: 150_000 }))
      .toEqual({ contextBudget: { contextWindowTokens: 200_000, compactAtTokens: 150_000 } });
  });

  it("rejects out-of-range and non-integer values as CONFIG_INVALID", () => {
    for (const value of [0, -1, 1.5, 1_048_577, Number.NaN, "100", null]) {
      expect(codeOf(() => parseConfigPatch({ model_auto_compact_token_limit: value })), `limit ${String(value)}`).toBe("CONFIG_INVALID");
    }
    for (const value of [-1, 101, 50.5, Number.NaN, "50", null]) {
      expect(codeOf(() => parseConfigPatch({ model_post_turn_compact_threshold_percent: value })), `percent ${String(value)}`).toBe("CONFIG_INVALID");
    }
    expect(codeOf(() => parseConfigPatch({ contextBudget: { compactAtTokens: 0 } }))).toBe("CONFIG_INVALID");
  });

  it("reports percent 0 (Codex: turn-end compaction off) as unsupported instead of mapping it to the default", () => {
    const error = errorOf(() => parseConfigPatch({ model_post_turn_compact_threshold_percent: 0 }));
    expect(error.code).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(error.key).toBe("model_post_turn_compact_threshold_percent");
    expect(configFailureMessage(error)).toBe("CONFIG_UNSUPPORTED_KEY key=model_post_turn_compact_threshold_percent");
  });

  it("accepts scope = total (the only behaviour nexora has) and reports body_after_prefix as unsupported", () => {
    expect(parseConfigPatch({ model_auto_compact_token_limit_scope: "total" })).toEqual({});
    expect(parseConfigPatch({ model_auto_compact_token_limit_scope: "total", model_auto_compact_token_limit: 10 }))
      .toEqual({ contextBudget: { compactAtTokens: 10 } });
    const error = errorOf(() => parseConfigPatch({ model_auto_compact_token_limit_scope: "body_after_prefix" }));
    expect(error.code).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(configFailureMessage(error)).toBe("CONFIG_UNSUPPORTED_KEY key=model_auto_compact_token_limit_scope");
    expect(codeOf(() => parseConfigPatch({ model_auto_compact_token_limit_scope: secret }))).toBe("CONFIG_INVALID");
  });

  it("rejects conflicting spellings in one layer instead of picking one", () => {
    // ratio vs tokens (canonical, alias, and mixed)
    expect(codeOf(() => parseConfigPatch({ contextBudget: { compactAtRatio: 0.5, compactAtTokens: 100 } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ model_auto_compact_token_limit: 100, contextBudget: { compactAtRatio: 0.5 } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ model_post_turn_compact_threshold_percent: 50, contextBudget: { compactAtTokens: 100 } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ model_auto_compact_token_limit: 100, model_post_turn_compact_threshold_percent: 50 }))).toBe("CONFIG_INVALID");
    // alias vs canonical of the same unit must agree
    expect(codeOf(() => parseConfigPatch({ model_auto_compact_token_limit: 100, contextBudget: { compactAtTokens: 101 } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ model_post_turn_compact_threshold_percent: 50, contextBudget: { compactAtRatio: 0.51 } }))).toBe("CONFIG_INVALID");
    expect(parseConfigPatch({ model_auto_compact_token_limit: 100, contextBudget: { compactAtTokens: 100 } })).toEqual({ contextBudget: { compactAtTokens: 100 } });
  });
});

describe("threshold and parameter layering", () => {
  it("lets the higher layer's spelling replace the other, and drops the stale origin", () => {
    const tokens = resolveConfig({ defaults, user: parseConfigPatch({ model_auto_compact_token_limit: 4_000 }) });
    expect(tokens.config.contextBudget).toEqual({ contextWindowTokens: 128_000, reserveOutputTokens: 8_192, compactAtTokens: 4_000 });
    expect(tokens.origins["contextBudget.compactAtTokens"]).toEqual({ layer: "user" });
    expect(tokens.origins["contextBudget.compactAtRatio"]).toBeUndefined();

    const back = resolveConfig({
      defaults,
      user: parseConfigPatch({ model_auto_compact_token_limit: 4_000 }),
      project: parseConfigPatch({ model_post_turn_compact_threshold_percent: 60 }),
    });
    expect(back.config.contextBudget).toEqual({ contextWindowTokens: 128_000, reserveOutputTokens: 8_192, compactAtRatio: 0.6 });
    expect(back.origins["contextBudget.compactAtRatio"]).toEqual({ layer: "project" });
    expect(back.origins["contextBudget.compactAtTokens"]).toBeUndefined();

    // A layer that does not touch the threshold keeps whichever spelling is active.
    const kept = resolveConfig({
      defaults,
      user: parseConfigPatch({ model_auto_compact_token_limit: 4_000 }),
      project: parseConfigPatch({ contextBudget: { reserveOutputTokens: 1 } }),
    });
    expect(kept.config.contextBudget).toEqual({ contextWindowTokens: 128_000, reserveOutputTokens: 1, compactAtTokens: 4_000 });
  });

  it("keeps the default ratio and a stable revision when nothing is configured", () => {
    const resolved = resolveConfig({ defaults });
    expect(resolved.config.contextBudget.compactAtRatio).toBe(0.8);
    expect(resolved.config.contextBudget.compactAtTokens).toBeUndefined();
    expect(resolveConfig({ defaults, user: parseConfigPatch({ model_post_turn_compact_threshold_percent: 80 }) }).revision)
      .toBe(resolveConfig({ defaults, user: parseConfigPatch({ contextBudget: { compactAtRatio: 0.8 } }) }).revision);
  });

  it("accepts a token threshold above the window: clamping happens when the budget is decided", () => {
    const resolved = user({ model_context_window: 10_000, model_auto_compact_token_limit: 50_000 });
    expect(resolved.config.contextBudget).toMatchObject({ contextWindowTokens: 10_000, compactAtTokens: 50_000 });
  });

  it("merges reasoning and text leaf by leaf across layers", () => {
    const resolved = resolveConfig({
      defaults,
      user: parseConfigPatch({ model_reasoning_effort: "high", model_verbosity: "low", modelParameters: { temperature: 0.1 } }),
      project: parseConfigPatch({ model_reasoning_summary: "concise" }),
    });
    expect(resolved.config.modelParameters).toEqual({
      temperature: 0.1, reasoning: { effort: "high", summary: "concise" }, text: { verbosity: "low" },
    });
    expect(resolved.origins["modelParameters.reasoning"]).toEqual({ layer: "project" });

    const overridden = resolveConfig({
      defaults,
      user: parseConfigPatch({ model_reasoning_effort: "high" }),
      project: parseConfigPatch({ model_reasoning_effort: "low" }),
    });
    expect(overridden.config.modelParameters.reasoning).toEqual({ effort: "low" });
  });

  it("lets a Turn adjust the parameters it is allowed to change", () => {
    const resolved = resolveConfig({
      defaults,
      user: parseConfigPatch({ model_reasoning_effort: "high" }),
      turn: parseConfigPatch({ model_verbosity: "low" }),
    });
    expect(resolved.config.modelParameters).toEqual({ reasoning: { effort: "high" }, text: { verbosity: "low" } });
    expect(codeOf(() => resolveConfig({ defaults, turn: parseConfigPatch({ model_auto_compact_token_limit: 10 }) }))).toBe("CONFIG_POLICY_VIOLATION");
  });
});

describe("project layer rules (ADR-0047)", () => {
  it("allows behaviour parameters and thresholds from the project", () => {
    const resolved = resolveConfig({
      defaults,
      project: parseConfigPatch({
        model_reasoning_effort: "low", model_reasoning_summary: "none", model_verbosity: "high",
        model_auto_compact_token_limit: 50_000, model_auto_compact_token_limit_scope: "total",
      }),
    });
    expect(resolved.config.modelParameters).toEqual({ reasoning: { effort: "low", summary: "none" }, text: { verbosity: "high" } });
    expect(resolved.config.contextBudget.compactAtTokens).toBe(50_000);
    expect(resolved.origins["contextBudget.compactAtTokens"]).toEqual({ layer: "project" });
  });

  it("forbids service_tier in the project layer under either spelling, and keeps it in the user layer", () => {
    for (const patch of [{ service_tier: "priority" }, { modelParameters: { service_tier: "flex" } }]) {
      expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch(patch) }))).toBe("CONFIG_POLICY_VIOLATION");
    }
    expect(resolveConfig({ defaults, user: parseConfigPatch({ service_tier: "priority" }) }).config.modelParameters.service_tier).toBe("priority");
    // A project may not even restate the user's value: the rule is about the layer, not the effect.
    expect(codeOf(() => resolveConfig({
      defaults, user: parseConfigPatch({ service_tier: "priority" }), project: parseConfigPatch({ service_tier: "priority" }),
    }))).toBe("CONFIG_POLICY_VIOLATION");
  });

  it("does not let these keys weaken the existing project restrictions", () => {
    for (const patch of [{ model_provider: "vendor" }, { provider: "openai" }, { network_access: true }]) {
      expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch({ model_reasoning_effort: "low", ...patch }) })))
        .toBe("CONFIG_POLICY_VIOLATION");
    }
  });
});

describe("provider capability validation", () => {
  const select = (provider: string, id: string) => ({ model: { provider, id }, providers });

  it("rejects reasoning, verbosity and service tier for transports without a wire mapping", () => {
    for (const provider of ["vendor", "claude"]) {
      for (const patch of [
        { model_reasoning_effort: "low" }, { model_reasoning_summary: "auto" }, { model_verbosity: "low" }, { service_tier: "flex" },
        { modelParameters: { reasoning: { summary: "none" } } },
      ]) {
        const error = errorOf(() => user({ ...patch, ...select(provider, "m") }));
        expect(error.code, `${provider} ${JSON.stringify(patch)}`).toBe("CONFIG_INVALID");
        expect(error.message).not.toContain(provider);
      }
    }
  });

  it("still accepts the parameters those transports do implement", () => {
    for (const provider of ["vendor", "claude"]) {
      const resolved = user({ modelParameters: { temperature: 0.3, top_p: 0.5, max_output_tokens: 100 }, ...select(provider, "m") });
      expect(resolved.config.modelParameters).toEqual({ temperature: 0.3, top_p: 0.5, max_output_tokens: 100 });
    }
  });

  it("accepts them on a Responses transport", () => {
    const resolved = user({ model_reasoning_effort: "xhigh", model_verbosity: "low", service_tier: "flex", ...select("plain", "m") });
    expect(resolved.config.modelParameters).toEqual({ reasoning: { effort: "xhigh" }, text: { verbosity: "low" }, service_tier: "flex" });
    expect(user({ model_reasoning_effort: "low" }).config.modelParameters.reasoning).toEqual({ effort: "low" });
  });

  it("gates reasoning.summary on the model's reasoningSummaries capability, except `none`", () => {
    expect(codeOf(() => user({ model_reasoning_summary: "detailed", ...select("plain", "no-summary") }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => user({ model_reasoning_summary: "none", ...select("plain", "no-summary") }))).toBeUndefined();
    expect(codeOf(() => user({ model_reasoning_effort: "low", ...select("plain", "no-summary") }))).toBeUndefined();
    expect(codeOf(() => user({ model_reasoning_summary: "detailed", ...select("plain", "m") }))).toBeUndefined();
  });

  it("checks the resolved selection, so a Turn switching model is validated too", () => {
    const base = parseConfigPatch({ model_reasoning_effort: "low", ...select("plain", "m") });
    expect(codeOf(() => resolveConfig({ defaults, user: base }))).toBeUndefined();
    expect(codeOf(() => resolveConfig({ defaults, user: base, turn: parseConfigPatch({ model: { provider: "vendor", id: "m" } }) })))
      .toBe("CONFIG_INVALID");
  });

  it("leaves unknown providers and the scripted provider to the runtime", () => {
    expect(codeOf(() => user({ model_reasoning_effort: "low", model: { provider: "ghost", id: "m" }, providers }))).toBeUndefined();
    expect(codeOf(() => user({ model_reasoning_effort: "low" }))).toBeUndefined();
    expect(resolveConfig({ defaults, user: parseConfigPatch({ model_reasoning_effort: "low" }) }).config.provider).toBe("scripted");
  });
});
