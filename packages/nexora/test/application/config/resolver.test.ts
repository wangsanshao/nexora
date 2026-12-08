import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import type { JsonValue } from "../../../src/domain/json-value.js";
import { createToolCallIntentV1 } from "../../../src/domain/canonical-intent.js";
import { samplingStepId, threadId, toolCallId, turnId } from "../../../src/domain/model.js";
import { decidePolicy, type ApprovalMode, type PermissionProfile, type PolicySideEffect } from "../../../src/domain/policy.js";
import { ConfigError, parseConfigPatch, type ConfigPatch } from "../../../src/application/config/schema.js";
import { createDefaultConfig, resolveConfig } from "../../../src/application/config/resolver.js";

const defaults = createDefaultConfig({ stateDir: "/tmp/nexora-config-test" });

describe("six-layer configuration resolver", () => {
  it("has safe complete defaults", () => {
    expect(defaults).toEqual({ provider: "scripted", stateDir: "/tmp/nexora-config-test", modelName: "scripted-chat", modelParameters: {},
      retryPolicy: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 8_000, jitterRatio: 0.2 },
      contextBudget: { contextWindowTokens: 128_000, reserveOutputTokens: 8_192, compactAtRatio: 0.8 },
      maxSamplingSteps: 100,
      permissionProfile: "untrusted", approvalMode: "on-risk" });
    expect(Object.isFrozen(defaults.retryPolicy)).toBe(true);
    expect(() => createDefaultConfig({ stateDir: "\0" })).toThrow(ConfigError);
  });

  it("defaults maxSamplingSteps to 100 and lets any layer override it", () => {
    expect(resolveConfig({ defaults }).config.maxSamplingSteps).toBe(100);
    const user = resolveConfig({ defaults, user: { maxSamplingSteps: 250 } });
    expect(user.config.maxSamplingSteps).toBe(250);
    expect(user.origins.maxSamplingSteps).toEqual({ layer: "user" });
    // The CLI `-c maxSamplingSteps=N` override is the `cli` layer.
    const cli = resolveConfig({ defaults, user: { maxSamplingSteps: 250 }, cli: { maxSamplingSteps: 1_000 } });
    expect(cli.config.maxSamplingSteps).toBe(1_000);
    expect(cli.origins.maxSamplingSteps).toEqual({ layer: "cli" });
    // An omitted override keeps the default origin.
    expect(resolveConfig({ defaults }).origins.maxSamplingSteps).toEqual({ layer: "defaults" });
  });

  it("requires materialized provider and tracks allowed provider origins and revisions", () => {
    const incomplete = Object.fromEntries(Object.entries(defaults).filter(([key]) => key !== "provider"));
    expect(() => resolveConfig({ defaults: incomplete as typeof defaults })).toThrow(ConfigError);
    const user = resolveConfig({ defaults, user: { provider: "openai" } });
    expect(user.config.provider).toBe("openai");
    expect(user.origins.provider).toEqual({ layer: "user" });
    expect(user.revision).not.toBe(resolveConfig({ defaults }).revision);
    const environment = resolveConfig({ defaults, user: { provider: "openai" }, environment: { provider: "scripted" } });
    expect(environment.config.provider).toBe("scripted");
    expect(environment.origins.provider).toEqual({ layer: "environment" });
    const cli = resolveConfig({ defaults, user: { provider: "openai" }, environment: { provider: "scripted" }, cli: { provider: "openai" } });
    expect(cli.config.provider).toBe("openai");
    expect(cli.origins.provider).toEqual({ layer: "cli" });
    expect(cli.revision).toBe(user.revision);
  });

  it.each(["scripted", "openai"] as const)("always rejects project and turn provider %s even when covered", (provider) => {
    for (const userProvider of ["scripted", "openai"] as const) {
      expect(() => resolveConfig({ defaults, user: { provider: userProvider }, project: { provider }, cli: { provider: "scripted" } }))
        .toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
      expect(() => resolveConfig({ defaults, turn: { provider } }))
        .toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    }
  });

  it("merges leaves in precedence order and reports origins only for materialized leaves", () => {
    const result = resolveConfig({ defaults,
      user: { modelName: "user", modelParameters: { temperature: 1, top_p: 0.7 }, retryPolicy: { maxAttempts: 4 } },
      project: { modelName: "project", modelParameters: { temperature: 0.9 } },
      environment: { modelName: "environment", modelParameters: { temperature: 0.8 } },
      cli: { modelName: "cli", modelParameters: { temperature: 0.7 }, contextBudget: { compactAtRatio: 0.9 } },
      turn: { modelParameters: { temperature: 0.6 }, retryPolicy: { maxAttempts: 5 } },
    });
    expect(result.config.modelName).toBe("cli");
    expect(result.config.modelParameters).toEqual({ temperature: 0.6, top_p: 0.7 });
    expect(result.config.retryPolicy).toEqual({ ...defaults.retryPolicy, maxAttempts: 5 });
    expect(result.origins).toMatchObject({ modelName: { layer: "cli" }, "modelParameters.temperature": { layer: "turn" },
      "modelParameters.top_p": { layer: "user" }, "retryPolicy.maxAttempts": { layer: "turn" },
      "retryPolicy.baseDelayMs": { layer: "defaults" }, "contextBudget.compactAtRatio": { layer: "cli" }, stateDir: { layer: "defaults" } });
    expect(result.origins.modelParameters).toBeUndefined();
    expect(result.origins["modelParameters.max_output_tokens"]).toBeUndefined();
    expect(result.revision).toBe(hashCanonicalJson(result.config as unknown as JsonValue));
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.origins)).toBe(true);
    expect(Object.isFrozen(result.origins.modelName)).toBe(true);
    expect(Object.isFrozen(result.config.contextBudget)).toBe(true);
  });

  it("validates each lower layer before higher overrides and validates merged cross-field limits", () => {
    expect(() => resolveConfig({ defaults, user: { modelParameters: { temperature: 3 } }, cli: { modelParameters: { temperature: 1 } } })).toThrow(ConfigError);
    expect(() => resolveConfig({ defaults, user: { retryPolicy: { baseDelayMs: 9_000 } }, cli: { retryPolicy: { maxDelayMs: 10_000 } } })).toThrow(ConfigError);
    expect(() => resolveConfig({ defaults, user: { contextBudget: { contextWindowTokens: 8_192 } }, cli: { contextBudget: { reserveOutputTokens: 0 } } })).toThrow(ConfigError);
    expect(() => resolveConfig({ defaults: { ...defaults, retryPolicy: { ...defaults.retryPolicy, maxAttempts: 0 } }, user: { retryPolicy: { maxAttempts: 1 } } })).toThrow(ConfigError);
    expect(() => resolveConfig({ defaults: { stateDir: "ok" } as typeof defaults })).toThrow(ConfigError);
  });

  it("revision is derived from effective values, not origin or object insertion order", () => {
    const first = resolveConfig({ defaults, user: { modelParameters: { temperature: 1, top_p: 0.5 } } });
    const second = resolveConfig({ defaults, cli: { modelParameters: { top_p: 0.5, temperature: 1 } } });
    expect(first.revision).toBe(second.revision);
    expect(first.origins).not.toEqual(second.origins);
    expect(resolveConfig({ defaults, cli: { modelName: "different" } }).revision).not.toBe(first.revision);
    expect(resolveConfig({ defaults, turn: { modelParameters: {} } }).revision).toBe(resolveConfig({ defaults }).revision);
  });

  it("rejects project state directory, secret fields, profile escalation, and turn permissions", () => {
    for (const project of [{ stateDir: defaults.stateDir }, { permissionProfile: "workspace-write" }, { permissionProfile: "dangerous-host-access" },
      { credentials: "secret" }, { endpoint: "secret" }, { mcpServers: {} }, { shell: "secret" }, { otel: {} }]) {
      expect(() => resolveConfig({ defaults, project: project as ConfigPatch, cli: { permissionProfile: "dangerous-host-access" } })).toThrow(ConfigError);
    }
    for (const turn of [{ stateDir: "another" }, { permissionProfile: "untrusted" }, { approvalMode: "always" },
      { modelName: "another" }, { contextBudget: { compactAtRatio: 0.9 } }, { contextBudget: {} }]) {
      expect(() => resolveConfig({ defaults, turn: turn as ConfigPatch })).toThrow(ConfigError);
    }
    expect(resolveConfig({ defaults, user: { permissionProfile: "workspace-write" }, project: { permissionProfile: "untrusted", approvalMode: "always" } }).config.permissionProfile).toBe("untrusted");
  });

  it("compares actual policy outcomes rather than interpreting never as auto-approve", () => {
    expect(resolveConfig({ defaults, project: { approvalMode: "never" } }).config.approvalMode).toBe("never");
    expect(resolveConfig({ defaults, project: { approvalMode: "always" } }).config.approvalMode).toBe("always");
    expect(() => resolveConfig({ defaults, user: { approvalMode: "always" }, project: { approvalMode: "on-risk" } })).toThrow(ConfigError);
    expect(() => resolveConfig({ defaults, user: { approvalMode: "always" }, project: { approvalMode: "never" } })).toThrow(ConfigError);
    expect(() => resolveConfig({ defaults, user: { approvalMode: "never" }, project: { approvalMode: "always" } })).toThrow(ConfigError);
    expect(() => resolveConfig({ defaults, user: { approvalMode: "never" }, project: { approvalMode: "on-risk" } })).toThrow(ConfigError);
    expect(resolveConfig({ defaults, user: { permissionProfile: "dangerous-host-access", approvalMode: "on-risk" },
      project: { permissionProfile: "workspace-write", approvalMode: "never" } }).config.approvalMode).toBe("never");
  });

  it("accepts exactly the project policy combinations that cannot escalate real side-effect outcomes", () => {
    const profiles: PermissionProfile[] = ["untrusted", "workspace-write", "dangerous-host-access"];
    const modes: ApprovalMode[] = ["always", "on-risk", "never"];
    const effects: PolicySideEffect[] = ["none", "read", "write", "process", "network"];
    const ranks = { deny: 0, needs_approval: 1, allow: 2 } as const;
    const tool = { name: "test", revision: "1" };
    const policyRevision = "config-test";
    const intent = createToolCallIntentV1({
      call: { threadId: threadId("test"), turnId: turnId("test"), stepId: samplingStepId("test"), callId: toolCallId("test"), callIndex: 0 },
      tool, argumentsHash: hashCanonicalJson({}), arguments: {},
      snapshot: { toolCatalogRevision: "test", visibleSpecsHash: hashCanonicalJson([]) },
      environment: { cwd: "/", workspaceRoots: [], platform: "test" }, policyRevision,
    });
    for (const baselineProfile of profiles) for (const baselineMode of modes) {
      for (const projectProfile of profiles) for (const projectMode of modes) {
        const user = { permissionProfile: baselineProfile, approvalMode: baselineMode };
        const project = { permissionProfile: projectProfile, approvalMode: projectMode };
        const allowed = profiles.indexOf(projectProfile) <= profiles.indexOf(baselineProfile) && effects.every((sideEffect) => {
          const input = { intent, tool: { ...tool, sideEffect } };
          return ranks[decidePolicy({ ...project, policyRevision }, input).outcome]
            <= ranks[decidePolicy({ ...user, policyRevision }, input).outcome];
        });
        if (allowed) expect(resolveConfig({ defaults, user, project }).config).toMatchObject(project);
        else expect(() => resolveConfig({ defaults, user, project })).toThrow(ConfigError);
      }
    }
  });

  it("property: an illegal lower numeric leaf cannot be hidden by higher layers", () => {
    fc.assert(fc.property(fc.oneof(fc.integer({ min: 201, max: 1_000 }), fc.integer({ min: -1_000, max: -1 })), (value) => {
      expect(() => resolveConfig({ defaults, user: { modelParameters: { temperature: value / 100 } },
        project: { modelParameters: { temperature: 1 } }, environment: { modelParameters: { temperature: 1 } },
        cli: { modelParameters: { temperature: 1 } }, turn: { modelParameters: { temperature: 1 } },
      })).toThrow(ConfigError);
    }), { numRuns: 100 });
  });

  it("property: the highest present layer owns a leaf and omitted leaves retain their origin", () => {
    fc.assert(fc.property(fc.array(fc.option(fc.integer({ min: 0, max: 200 }), { nil: undefined }), { minLength: 5, maxLength: 5 }), (values) => {
      const layers = ["user", "project", "environment", "cli", "turn"] as const;
      const patches: Partial<Record<typeof layers[number], ConfigPatch>> = {};
      let expected: number | undefined;
      let owner: string | undefined;
      values.forEach((value, index) => {
        const layer = layers[index]!;
        if (value === undefined) return;
        patches[layer] = { modelParameters: { temperature: value / 100 } };
        expected = value / 100;
        owner = layer;
      });
      const result = resolveConfig({ defaults, ...patches });
      expect(result.config.modelParameters.temperature).toBe(expected);
      expect(result.origins["modelParameters.temperature"]?.layer).toBe(owner);
      expect(result.origins["retryPolicy.maxAttempts"]?.layer).toBe("defaults");
    }), { numRuns: 100 });
  });

  it("accepts MCP servers from the user layer only", () => {
    const mcp = parseConfigPatch({ mcp: { servers: [{ name: "local", command: "node", readOnly: true }] } }).mcp!;
    const user = resolveConfig({ defaults, user: { mcp } });
    expect(user.config.mcp?.servers.map((server) => server.name)).toEqual(["local"]);
    expect(user.origins["mcp.servers"]).toEqual({ layer: "user" });
    expect(user.revision).not.toBe(resolveConfig({ defaults }).revision);

    // A repository must not be able to start a command by being opened.
    for (const layers of [{ project: { mcp } }, { turn: { mcp } }]) {
      expect(() => resolveConfig({ defaults, ...layers }))
        .toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    }
  });

  it("accepts MCP oauth auth from the user layer and rejects it from project and turn layers", () => {
    const mcp = parseConfigPatch({ mcp: { servers: [{ name: "remote", url: "https://mcp.example.com/mcp", auth: { type: "oauth", clientId: "cli" } }] } }).mcp!;
    const user = resolveConfig({ defaults, user: { mcp } });
    expect(user.config.mcp?.servers[0]).toMatchObject({ auth: { type: "oauth", clientId: "cli" } });
    for (const layers of [{ project: { mcp } }, { turn: { mcp } }]) {
      expect(() => resolveConfig({ defaults, ...layers }))
        .toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    }
    // Conflicting static Authorization header is rejected where the layer is parsed.
    expect(() => parseConfigPatch({ mcp: { servers: [{ name: "remote", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer x" }, auth: { type: "oauth" } }] } }))
      .toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
  });

  it("projects model into provider/modelName and lets a Turn switch only the model", () => {
    const user = resolveConfig({ defaults, user: { model: { provider: "openai", id: "gpt-5.1" } } });
    expect(user.config).toMatchObject({ provider: "openai", modelName: "gpt-5.1", model: { provider: "openai", id: "gpt-5.1" } });
    expect(user.origins.provider).toEqual({ layer: "user" });
    expect(user.origins["model.id"]).toEqual({ layer: "user" });

    const turn = resolveConfig({ defaults, user: { model: { provider: "openai", id: "gpt-5.1" } }, turn: { model: { provider: "openai", id: "gpt-5.2" } } });
    expect(turn.config.modelName).toBe("gpt-5.2");
    expect(turn.origins.modelName).toEqual({ layer: "turn" });

    const legacy = resolveConfig({ defaults, user: { provider: "openai", modelName: "legacy" }, cli: { modelName: "cli-model" } });
    expect(legacy.config).toMatchObject({ provider: "openai", modelName: "cli-model", model: { provider: "openai", id: "cli-model" } });
  });

  it("refuses providers and model selection from a project", () => {
    const providers = { p: { kind: "openai-chat" as const, baseUrl: "https://example.invalid/v1", models: [] } };
    for (const layers of [
      { project: { providers } },
      { project: { model: { provider: "openai", id: "project-model" } } },
      { turn: { providers } },
    ]) {
      expect(() => resolveConfig({ defaults, ...layers }))
        .toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    }
  });

  it("does not let the legacy provider flag rename a configured provider", () => {
    const providers = { deepseek: { kind: "openai-chat" as const, baseUrl: "https://api.deepseek.com/v1", models: [] } };
    const selection = { provider: "deepseek", id: "deepseek-chat" };

    // `--provider openai` selects a real endpoint; it must not overwrite the
    // provider the user configured, or the registry lookup fails with
    // provider_unknown.
    const resolved = resolveConfig({ defaults, user: { providers, model: selection }, cli: { provider: "openai" } });
    expect(resolved.config.model).toEqual(selection);
    expect(resolved.config.provider).toBe("openai");

    const scripted = resolveConfig({ defaults, user: { providers, model: selection }, cli: { provider: "scripted" } });
    expect(scripted.config.model?.provider).toBe("scripted");
    expect(scripted.config.provider).toBe("scripted");
  });
});
