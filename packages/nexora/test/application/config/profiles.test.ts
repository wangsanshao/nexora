import { describe, expect, it } from "vitest";

import { parseToml } from "../../../src/adapters/config/toml.js";
import { createDefaultConfig, resolveConfig, type ResolveConfigOptions } from "../../../src/application/config/resolver.js";
import { ConfigError, configSchema, parseConfigDocument, parseConfigPatch } from "../../../src/application/config/schema.js";
import { currentConfigSchemaVersion } from "../../../src/application/config/migrations.js";

const defaults = createDefaultConfig({ stateDir: "/tmp/nexora-profiles-test" });
const secret = "secret-fixture-not-for-diagnostics";

type Layers = Omit<ResolveConfigOptions, "defaults">;

function resolve(layers: Layers) {
  return resolveConfig({ defaults, ...layers });
}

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

describe("profile expansion inside a layer", () => {
  it("overrides the layer's own values with the selected user profile, leaf by leaf", () => {
    const result = resolve({
      user: parseConfigPatch({
        modelName: "base", modelParameters: { temperature: 1, top_p: 0.7 }, profile: "fast",
        profiles: { fast: { modelName: "mini", modelParameters: { top_p: 0.5 } } },
      }),
    });
    expect(result.config.modelName).toBe("mini");
    expect(result.config.modelParameters).toEqual({ temperature: 1, top_p: 0.5 });
    expect(result.origins.modelName).toEqual({ layer: "user", profile: "fast" });
    expect(result.origins["modelParameters.top_p"]).toEqual({ layer: "user", profile: "fast" });
    expect(result.origins["modelParameters.temperature"]).toEqual({ layer: "user" });
    expect(result.profile).toEqual({ name: "fast", source: "user", layers: ["user"] });
    // Selection and definitions are not configuration.
    expect(Object.keys(result.config)).not.toContain("profile");
    expect(Object.keys(result.config)).not.toContain("profiles");
    expect(Object.keys(result.origins).filter((key) => key.startsWith("profile"))).toEqual([]);
  });

  it("validates but does not apply profiles when none is selected", () => {
    const user = parseConfigPatch({ modelName: "base", profiles: { fast: { modelName: "mini" } } });
    const result = resolve({ user });
    expect(result.config.modelName).toBe("base");
    expect(result.profile).toBeUndefined();
    expect(result.revision).toBe(resolve({ user: { modelName: "base" } }).revision);
  });

  it("keeps the layer order: user profile < project values < environment < cli", () => {
    const user = parseConfigPatch({
      profile: "p", profiles: { p: { modelParameters: { temperature: 0.9 }, retryPolicy: { maxAttempts: 7 } } },
    });
    const project = { modelParameters: { temperature: 0.5 } };
    const afterProject = resolve({ user, project });
    expect(afterProject.config.modelParameters.temperature).toBe(0.5);
    expect(afterProject.origins["modelParameters.temperature"]).toEqual({ layer: "project" });
    expect(afterProject.config.retryPolicy.maxAttempts).toBe(7);
    expect(afterProject.origins["retryPolicy.maxAttempts"]).toEqual({ layer: "user", profile: "p" });
    const afterCli = resolve({ user, project, cli: { retryPolicy: { maxAttempts: 2 } } });
    expect(afterCli.config.retryPolicy.maxAttempts).toBe(2);
    expect(afterCli.origins["retryPolicy.maxAttempts"]).toEqual({ layer: "cli" });
  });

  it("expands a project profile on top of the project's own values and reports where it came from", () => {
    const result = resolve({
      user: { profile: "tight", profiles: { tight: { modelParameters: { temperature: 0.1 } } } },
      project: parseConfigPatch({
        modelParameters: { temperature: 0.5, top_p: 0.9 },
        profiles: { tight: { modelParameters: { temperature: 0.3 } }, other: { modelParameters: { temperature: 2 } } },
      }),
    });
    // user profile -> project base -> project profile
    expect(result.config.modelParameters).toEqual({ temperature: 0.3, top_p: 0.9 });
    expect(result.origins["modelParameters.temperature"]).toEqual({ layer: "project", profile: "tight" });
    expect(result.origins["modelParameters.top_p"]).toEqual({ layer: "project" });
    expect(result.profile).toEqual({ name: "tight", source: "user", layers: ["user", "project"] });
  });

  it("lets a profile defined only by the project be selected by the operator", () => {
    const result = resolve({
      user: { profile: "ci" },
      project: parseConfigPatch({ profiles: { ci: { approvalMode: "always" } } }),
    });
    expect(result.config.approvalMode).toBe("always");
    expect(result.profile).toEqual({ name: "ci", source: "user", layers: ["project"] });
  });
});

describe("profile selection", () => {
  const profiles = {
    a: { modelName: "from-a" }, b: { modelName: "from-b" }, c: { modelName: "from-c" }, d: { modelName: "from-d" },
  };

  it("prefers profileOverride, then cli, then environment, then user", () => {
    const user = parseConfigPatch({ profile: "a", profiles });
    expect(resolve({ user }).config.modelName).toBe("from-a");
    expect(resolve({ user, environment: { profile: "b" } }).profile).toEqual({ name: "b", source: "environment", layers: ["user"] });
    expect(resolve({ user, environment: { profile: "b" }, cli: { profile: "c" } }).profile)
      .toEqual({ name: "c", source: "cli", layers: ["user"] });
    const overridden = resolve({ user, environment: { profile: "b" }, cli: { profile: "c" }, profileOverride: "d" });
    expect(overridden.config.modelName).toBe("from-d");
    expect(overridden.profile).toEqual({ name: "d", source: "cli", layers: ["user"] });
  });

  it("rejects a name no layer defines instead of falling back to the base values", () => {
    expect(codeOf(() => resolve({ user: parseConfigPatch({ profile: "ghost", profiles }) }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => resolve({ user: { profile: "ghost" } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => resolve({ user: parseConfigPatch({ profiles }), profileOverride: "ghost" }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => resolve({ profileOverride: "a" }))).toBe("CONFIG_INVALID");
  });

  it("validates the override like any profile name", () => {
    const user = parseConfigPatch({ profiles });
    for (const name of ["", "bad name", "a.b", "-a", "constructor", "__proto__", "x".repeat(33), secret + "!"]) {
      expect(codeOf(() => resolve({ user, profileOverride: name })), name).toBe("CONFIG_INVALID");
    }
  });

  it("does not report the profile name or any value in an error", () => {
    const error = errorOf(() => resolve({ user: { profile: "ghost-fixture" } }));
    expect(error.message).not.toContain("ghost-fixture");
  });
});

describe("profile schema", () => {
  it("accepts names within the character set and length and rejects everything else", () => {
    for (const name of ["a", "fast", "gpt-5_mini", "A1", "x".repeat(32)]) {
      expect(parseConfigPatch({ profile: name, profiles: { [name]: {} } }).profile, name).toBe(name);
    }
    for (const name of ["", "a b", "a.b", "-a", "_a", "constructor", "prototype", "é", "x".repeat(33)]) {
      expect(codeOf(() => parseConfigPatch({ profile: name })), name).toBe("CONFIG_INVALID");
      expect(codeOf(() => parseConfigPatch({ profiles: { [name]: {} } })), name).toBe("CONFIG_INVALID");
    }
    expect(codeOf(() => parseConfigPatch({ profile: 3 }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ profile: null }))).toBe("CONFIG_INVALID");
  });

  it("limits the number of profiles and requires each to be a table", () => {
    const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, {}]));
    expect(Object.keys(parseConfigPatch({ profiles: many(16) }).profiles ?? {})).toHaveLength(16);
    expect(codeOf(() => parseConfigPatch({ profiles: many(17) }))).toBe("CONFIG_INVALID");
    for (const bad of [null, [], "x", 1, true]) {
      expect(codeOf(() => parseConfigPatch({ profiles: { a: bad } }))).toBe("CONFIG_INVALID");
      expect(codeOf(() => parseConfigPatch({ profiles: bad }))).toBe("CONFIG_INVALID");
    }
  });

  it("rejects a profile that nests or selects another profile", () => {
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { profile: "b" }, b: {} } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { profiles: { b: {} } } } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { profiles: {} } } }))).toBe("CONFIG_INVALID");
  });

  it("keeps a recognised Codex key it cannot honour a CONFIG_UNSUPPORTED_KEY inside a profile, and a typo a CONFIG_INVALID", () => {
    const unsupported = errorOf(() => parseConfigPatch({ profiles: { a: { model_reasoning_effort: secret } } }));
    expect(unsupported.code).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(unsupported.key).toBe("model_reasoning_effort");
    expect(unsupported.message).not.toContain(secret);
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { features: {} } } }))).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { nonsense: secret } } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { apiKey: secret } } }))).toBe("CONFIG_INVALID");
  });

  it("validates profile values with the same rules as the top level", () => {
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { modelParameters: { temperature: 3 } } } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { permissionProfile: "root" } } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { retryPolicy: { baseDelayMs: 9, maxDelayMs: 1 } } } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { approval_policy: "never" } } }))).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(codeOf(() => parseConfigPatch({ profiles: { a: { modelName: "a", model: "b" } } }))).toBe("CONFIG_INVALID");
  });

  it("is idempotent, never aliases or freezes the caller's input, and sorts profiles by name", () => {
    const input = { profiles: { zed: { model: "z" }, alpha: { model_context_window: 64_000 } } };
    const once = parseConfigPatch(input);
    expect(Object.keys(once.profiles ?? {})).toEqual(["alpha", "zed"]);
    // Aliases fold inside a profile exactly as at the top level.
    expect(once.profiles).toEqual({ alpha: { contextBudget: { contextWindowTokens: 64_000 } }, zed: { modelName: "z" } });
    expect(parseConfigPatch(once)).toEqual(once);
    expect(Object.isFrozen(input.profiles.zed)).toBe(false);
    expect(Object.isFrozen(once.profiles?.zed)).toBe(true);
  });

  it("is part of the published JSON schema, with bodies that cannot nest", () => {
    const schema = configSchema as unknown as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties["profile"]).toMatchObject({ type: "string", maxLength: 32 });
    const profilesSchema = schema.properties["profiles"] as { maxProperties: number; additionalProperties: { additionalProperties: boolean; properties: Record<string, unknown> } };
    expect(profilesSchema.maxProperties).toBe(16);
    expect(profilesSchema.additionalProperties.additionalProperties).toBe(false);
    expect(profilesSchema.additionalProperties.properties).toHaveProperty("modelName");
    expect(profilesSchema.additionalProperties.properties).not.toHaveProperty("profile");
    expect(profilesSchema.additionalProperties.properties).not.toHaveProperty("profiles");
    expect(currentConfigSchemaVersion).toBe(4);
  });
});

describe("what a profile can not carry", () => {
  it.each([
    ["stateDir", { stateDir: "/elsewhere" }],
    ["providers", { providers: { p: { kind: "openai-responses", baseUrl: "https://example.com/v1", models: [{ id: "m" }] } } }],
    ["mcp", { mcp: { servers: [{ name: "alpha", command: "node" }] } }],
    ["mcp_servers", { mcp_servers: { alpha: { command: "node" } } }],
    ["a fully disabled mcp_servers", { mcp_servers: { alpha: { command: "node", enabled: false } } }],
    ["allowModelNetwork", { allowModelNetwork: true }],
    ["allowMcpNetwork", { allowMcpNetwork: true }],
    ["network_access", { network_access: true }],
  ])("rejects %s in a user profile, selected or not", (_name, body) => {
    const user = parseConfigPatch({ profiles: { p: body } });
    expect(codeOf(() => resolve({ user }))).toBe("CONFIG_POLICY_VIOLATION");
    expect(codeOf(() => resolve({ user: { ...user, profile: "p" } }))).toBe("CONFIG_POLICY_VIOLATION");
    expect(codeOf(() => resolve({ project: user }))).toBe("CONFIG_POLICY_VIOLATION");
  });

  it("keeps top-level consent out of the effective config and its revision", () => {
    const without = resolve({ user: { modelName: "m", profile: "p", profiles: { p: { approvalMode: "always" } } } });
    const withConsent = resolve({ user: { modelName: "m", allowModelNetwork: true, profile: "p", profiles: { p: { approvalMode: "always" } } } });
    expect(withConsent.config).toEqual(without.config);
    expect(withConsent.revision).toBe(without.revision);
    expect(Object.keys(withConsent.origins)).not.toContain("allowModelNetwork");
  });

  it("lets a user profile choose a provider the user defined, like the top level", () => {
    const user = parseConfigPatch({
      profile: "ds",
      profiles: { ds: { model_provider: "deepseek", model: "deepseek-chat" } },
    });
    const result = resolve({ user });
    expect(result.config.model).toEqual({ provider: "deepseek", id: "deepseek-chat" });
    expect(result.config.provider).toBe("openai");
    expect(result.origins["model.provider"]).toEqual({ layer: "user", profile: "ds" });
    expect(result.origins["model.id"]).toEqual({ layer: "user", profile: "ds" });
    const object = resolve({ user: parseConfigPatch({ profile: "o", profiles: { o: { model: { provider: "deepseek", id: "x" } } } }) });
    expect(object.config.model).toEqual({ provider: "deepseek", id: "x" });
  });

  it("folds Codex policy aliases per source, so a profile may override the layer's alias", () => {
    const user = parseConfigPatch({
      sandbox_mode: "read-only", approval_policy: "on-request",
      profile: "w", profiles: { w: { permissionProfile: "workspace-write", approvalMode: "on-risk" } },
    });
    const result = resolve({ user });
    expect(result.config.permissionProfile).toBe("workspace-write");
    expect(result.config.approvalMode).toBe("on-risk");
    expect(result.origins.permissionProfile).toEqual({ layer: "user", profile: "w" });
    // An alias and its canonical field still may not disagree inside one source.
    const conflicting = parseConfigPatch({ profile: "c", profiles: { c: { sandbox_mode: "read-only", permissionProfile: "workspace-write" } } });
    expect(codeOf(() => resolve({ user: conflicting }))).toBe("CONFIG_INVALID");
    const viaAlias = resolve({ user: parseConfigPatch({ profile: "a", profiles: { a: { sandbox_mode: "workspace-write", approval_policy: "untrusted" } } }) });
    expect(viaAlias.config.permissionProfile).toBe("workspace-write");
    expect(viaAlias.config.approvalMode).toBe("always");
  });
});

describe("placement rules", () => {
  it("lets only the user and project layers define profiles", () => {
    const profiles = { p: { modelName: "m" } };
    for (const layer of ["environment", "cli", "turn"] as const) {
      expect(codeOf(() => resolve({ [layer]: { profiles } })), layer).toBe("CONFIG_POLICY_VIOLATION");
    }
  });

  it("lets only the user, environment and cli layers select a profile", () => {
    expect(codeOf(() => resolve({ user: { profiles: { p: {} } }, project: { profile: "p" } }))).toBe("CONFIG_POLICY_VIOLATION");
    expect(codeOf(() => resolve({ user: { profiles: { p: {} } }, turn: { profile: "p" } }))).toBe("CONFIG_POLICY_VIOLATION");
    // Even when a higher layer selects the same name, the project's own key is refused.
    expect(codeOf(() => resolve({ user: { profile: "p", profiles: { p: {} } }, project: { profile: "p" } }))).toBe("CONFIG_POLICY_VIOLATION");
  });
});

describe("project profiles keep the project-layer rules", () => {
  const user = { permissionProfile: "workspace-write" as const, approvalMode: "on-risk" as const };

  it.each([
    ["provider", { provider: "openai" }],
    ["model_provider", { model_provider: "deepseek" }],
    ["object model", { model: { provider: "deepseek", id: "x" } }],
  ])("rejects %s in a project profile, even when nobody selects it", (_name, body) => {
    const project = parseConfigPatch({ profiles: { p: body } });
    expect(codeOf(() => resolve({ user, project }))).toBe("CONFIG_POLICY_VIOLATION");
    expect(codeOf(() => resolve({ user: { ...user, profile: "p" }, project }))).toBe("CONFIG_POLICY_VIOLATION");
  });

  it("accepts a bare model id in a project profile, like the project's own values", () => {
    const result = resolve({ user: { ...user, profile: "p" }, project: parseConfigPatch({ profiles: { p: { model: "project-model" } } }) });
    expect(result.config.modelName).toBe("project-model");
    expect(result.config.provider).toBe("scripted");
  });

  it("never lets a selected project profile widen permissions beyond what the layers below allow", () => {
    const base = { permissionProfile: "untrusted" as const, approvalMode: "always" as const };
    const widen = (body: object) => parseConfigPatch({ profiles: { w: body } });
    for (const body of [
      { permissionProfile: "workspace-write" },
      { permissionProfile: "dangerous-host-access" },
      { sandbox_mode: "danger-full-access" },
      { approvalMode: "never" },
      { approvalMode: "on-risk" },
    ]) {
      // Unselected: nothing runs, nothing is merged.
      expect(resolve({ user: base, project: widen(body) }).config.permissionProfile, JSON.stringify(body)).toBe("untrusted");
      expect(codeOf(() => resolve({ user: { ...base, profile: "w" }, project: widen(body) })), JSON.stringify(body))
        .toBe("CONFIG_POLICY_VIOLATION");
      expect(codeOf(() => resolve({ user: base, project: widen(body), profileOverride: "w" })), JSON.stringify(body))
        .toBe("CONFIG_POLICY_VIOLATION");
    }
  });

  it("allows a project profile that tightens, and compares each step with the layers below the project", () => {
    const tighten = resolve({
      user: { ...user, profile: "t" },
      project: parseConfigPatch({ profiles: { t: { permissionProfile: "untrusted", approvalMode: "always" } } }),
    });
    expect(tighten.config.permissionProfile).toBe("untrusted");
    expect(tighten.config.approvalMode).toBe("always");
    expect(tighten.origins.permissionProfile).toEqual({ layer: "project", profile: "t" });
    // A project base that is already tighter does not license its profile to widen past the user's baseline.
    expect(codeOf(() => resolve({
      user: { permissionProfile: "untrusted", approvalMode: "always", profile: "t" },
      project: parseConfigPatch({ permissionProfile: "untrusted", profiles: { t: { permissionProfile: "workspace-write" } } }),
    }))).toBe("CONFIG_POLICY_VIOLATION");
  });

  it("applies the same rules to a profile the operator selects from the command line", () => {
    const project = parseConfigPatch({ profiles: { w: { permissionProfile: "dangerous-host-access" } } });
    expect(codeOf(() => resolve({ user: { permissionProfile: "workspace-write" }, project, profileOverride: "w" }))).toBe("CONFIG_POLICY_VIOLATION");
  });
});

describe("effective-config revision", () => {
  it("reflects the expanded values, not the profile that produced them", () => {
    const viaProfile = resolve({ user: parseConfigPatch({ profile: "p", profiles: { p: { modelName: "m", modelParameters: { temperature: 0.4 } } } }) });
    const direct = resolve({ user: { modelName: "m", modelParameters: { temperature: 0.4 } } });
    const other = resolve({ user: parseConfigPatch({ profile: "q", profiles: { q: { modelName: "m", modelParameters: { temperature: 0.4 } } } }) });
    expect(viaProfile.revision).toBe(direct.revision);
    expect(other.revision).toBe(direct.revision);
    expect(resolve({ user: parseConfigPatch({ profile: "p", profiles: { p: { modelName: "m", modelParameters: { temperature: 0.5 } } } }) }).revision)
      .not.toBe(direct.revision);
    expect(viaProfile.config).toEqual(direct.config);
  });

  it("changes when the selection changes the effective values", () => {
    const user = parseConfigPatch({ profiles: { a: { modelName: "a" }, b: { modelName: "b" } } });
    expect(resolve({ user, profileOverride: "a" }).revision).not.toBe(resolve({ user, profileOverride: "b" }).revision);
    expect(resolve({ user, profileOverride: "a" }).revision).not.toBe(resolve({ user }).revision);
  });
});

describe("TOML round trip", () => {
  const toml = [
    'profile = "fast"',
    'modelName = "base"',
    "",
    "[modelParameters]",
    "temperature = 1",
    "",
    "[profiles.fast]",
    'model = "mini"',
    'sandbox_mode = "workspace-write"',
    "",
    "[profiles.fast.modelParameters]",
    "top_p = 0.5",
    "",
    "[profiles.slow.retryPolicy]",
    "maxAttempts = 9",
    "",
  ].join("\n");

  it("reads [profiles.x] tables written the way Codex spells them", () => {
    const document = parseToml(toml) as Record<string, unknown>;
    const user = parseConfigDocument({ schemaVersion: currentConfigSchemaVersion, ...document });
    expect(user.profile).toBe("fast");
    expect(Object.keys(user.profiles ?? {})).toEqual(["fast", "slow"]);
    const result = resolve({ user });
    expect(result.config.modelName).toBe("mini");
    expect(result.config.permissionProfile).toBe("workspace-write");
    expect(result.config.modelParameters).toEqual({ temperature: 1, top_p: 0.5 });
    expect(result.origins["modelParameters.top_p"]).toEqual({ layer: "user", profile: "fast" });
    expect(result.profile?.source).toBe("user");
  });

  it("produces the same effective configuration as the JSON spelling", () => {
    const fromToml = parseConfigDocument({ schemaVersion: currentConfigSchemaVersion, ...(parseToml(toml) as object) });
    const fromJson = parseConfigDocument({
      schemaVersion: currentConfigSchemaVersion,
      profile: "fast", modelName: "base", modelParameters: { temperature: 1 },
      profiles: {
        fast: { model: "mini", sandbox_mode: "workspace-write", modelParameters: { top_p: 0.5 } },
        slow: { retryPolicy: { maxAttempts: 9 } },
      },
    });
    expect(fromToml).toEqual(fromJson);
    expect(resolve({ user: fromToml }).revision).toBe(resolve({ user: fromJson }).revision);
  });

  it("rejects the same mistakes in TOML as in JSON", () => {
    for (const [source, code] of [
      ['[profiles.a]\nprofile = "b"\n', "CONFIG_INVALID"],
      ["[profiles.a.profiles.b]\nmodelName = \"x\"\n", "CONFIG_INVALID"],
      ['[profiles.a]\nmodel_reasoning_effort = "high"\n', "CONFIG_UNSUPPORTED_KEY"],
      ['[profiles."a b"]\nmodelName = "x"\n', "CONFIG_INVALID"],
      ["[profiles.a]\nstateDir = \"/x\"\n", undefined],
    ] as const) {
      const parse = () => resolve({ user: parseConfigDocument({ schemaVersion: currentConfigSchemaVersion, ...(parseToml(source) as object) }) });
      expect(codeOf(parse), source).toBe(code ?? "CONFIG_POLICY_VIOLATION");
    }
  });
});
