import { describe, expect, it } from "vitest";

import { createDefaultConfig, resolveConfig } from "../../../src/application/config/resolver.js";
import { ConfigError, configSchema, parseConfigDocument, parseConfigPatch } from "../../../src/application/config/schema.js";

const defaults = createDefaultConfig({ stateDir: "/tmp/nexora-commands-config-test" });

function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    if (error instanceof ConfigError) return error.code;
    throw error;
  }
  return undefined;
}

describe("commands.codexPrompts", () => {
  it("parses a boolean and round-trips through the parser", () => {
    for (const codexPrompts of [true, false]) {
      const parsed = parseConfigPatch({ commands: { codexPrompts } });
      expect(parsed.commands).toEqual({ codexPrompts });
      expect(parseConfigPatch(parsed)).toEqual(parsed);
    }
    expect(parseConfigPatch({ commands: {} }).commands).toEqual({});
    expect(parseConfigDocument({ schemaVersion: 1, commands: { codexPrompts: false } })).toEqual({ commands: { codexPrompts: false } });
  });

  it.each([
    ["a string", { commands: { codexPrompts: "false" } }],
    ["a number", { commands: { codexPrompts: 0 } }],
    ["null", { commands: { codexPrompts: null } }],
    ["an unknown sibling key", { commands: { codexPrompts: true, extra: 1 } }],
    ["a project directory switch that does not exist", { commands: { projectDirectory: true } }],
    ["an array", { commands: [] }],
    ["a scalar", { commands: true }],
    ["null commands", { commands: null }],
  ])("rejects %s", (_label, patch) => {
    expect(() => parseConfigPatch(patch)).toThrow(ConfigError);
  });

  it("publishes the key in the schema `config schema` prints", () => {
    expect(configSchema).toMatchObject({
      properties: {
        commands: { type: "object", additionalProperties: false, properties: { codexPrompts: { type: "boolean" } } },
      },
    });
    // Profiles reuse the field table, so the schema lists it there too even
    // though the resolver forbids it inside a profile.
    expect(JSON.stringify(configSchema)).toContain("codexPrompts");
  });

  it("is a user-layer setting: the effective config carries it and records its origin", () => {
    const resolved = resolveConfig({ defaults, user: parseConfigPatch({ commands: { codexPrompts: false } }) });
    expect(resolved.config.commands).toEqual({ codexPrompts: false });
    expect(resolved.origins["commands.codexPrompts"]).toEqual({ layer: "user" });
    expect(resolveConfig({ defaults }).config.commands).toBeUndefined();
  });

  it("is a policy violation in the project layer whatever its value", () => {
    for (const codexPrompts of [true, false]) {
      const project = parseConfigPatch({ commands: { codexPrompts } });
      expect(codeOf(() => resolveConfig({ defaults, project }))).toBe("CONFIG_POLICY_VIOLATION");
      // A user value does not make the project value acceptable.
      expect(codeOf(() => resolveConfig({ defaults, user: parseConfigPatch({ commands: { codexPrompts: true } }), project })))
        .toBe("CONFIG_POLICY_VIOLATION");
    }
    // Even an empty block is a statement about command discovery.
    expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch({ commands: {} }) }))).toBe("CONFIG_POLICY_VIOLATION");
  });

  it("is a policy violation inside any profile, project or user", () => {
    const profiles = { p: { commands: { codexPrompts: false } } };
    expect(codeOf(() => resolveConfig({ defaults, user: parseConfigPatch({ profiles }) }))).toBe("CONFIG_POLICY_VIOLATION");
    expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch({ profiles }) }))).toBe("CONFIG_POLICY_VIOLATION");
    expect(codeOf(() => resolveConfig({ defaults, user: parseConfigPatch({ profile: "p", profiles }) }))).toBe("CONFIG_POLICY_VIOLATION");
  });

  it("can not be set for one Turn", () => {
    expect(codeOf(() => resolveConfig({ defaults, turn: parseConfigPatch({ commands: { codexPrompts: false } }) })))
      .toBe("CONFIG_POLICY_VIOLATION");
  });
});
