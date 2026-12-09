import { describe, expect, it } from "vitest";

import {
  codexHandledTopLevelKeys,
  codexUnsupportedMcpServerKeys,
  codexUnsupportedTopLevelKeys,
  codexUnsupportedTuiKeys,
  isReportableUnsupportedKey,
} from "../../../src/application/config/codex-compat.js";
import { createDefaultConfig, resolveConfig } from "../../../src/application/config/resolver.js";
import { ConfigError, configSchema, parseConfigDocument, parseConfigPatch } from "../../../src/application/config/schema.js";
import { configFailureMessage } from "../../../src/cli/configuration.js";

/**
 * `ConfigToml` field names, in source order, from openai/codex main @ e5839cbc
 * (codex-rs/config/src/config_toml.rs:167-574). Kept independent of the
 * implementation on purpose: if upstream adds a key, this list is where the
 * review starts (docs/CODEX_CONFIG_ALIGNMENT.md).
 */
const codexConfigTomlKeys = [
  "model", "daybreak", "review_model", "model_provider", "model_context_window", "model_auto_compact_token_limit",
  "model_auto_compact_token_limit_scope", "model_post_turn_compact_threshold_percent", "approval_policy",
  "approvals_reviewer", "auto_review", "browser_use", "computer_use", "shell_environment_policy", "allow_login_shell",
  "sandbox_mode", "allow_symlinked_codex_home", "sandbox_workspace_write", "default_permissions", "permissions",
  "notify", "instructions", "developer_instructions", "include_permissions_instructions", "include_apps_instructions",
  "include_collaboration_mode_instructions", "include_environment_context", "include_environment_context_time",
  "model_instructions_file", "compact_prompt", "forced_chatgpt_workspace_id", "forced_login_method",
  "cli_auth_credentials_store", "mcp_servers", "mcp_enterprise_managed_auth", "mcp_oauth_credentials_store",
  "mcp_oauth_callback_port", "mcp_oauth_callback_url", "mcp_optional_startup_grace_ms", "model_providers",
  "project_doc_max_bytes", "project_doc_fallback_filenames", "tool_output_token_limit",
  "background_terminal_max_timeout", "thread_unload_delay_secs", "js_repl_node_path", "js_repl_node_module_dirs",
  "profile", "profiles", "history", "sqlite_home", "log_dir", "file_opener", "tui", "hide_agent_reasoning",
  "show_raw_agent_reasoning", "model_reasoning_effort", "plan_mode_reasoning_effort", "model_reasoning_summary",
  "model_verbosity", "model_catalog_json", "personality", "service_tier", "chatgpt_base_url", "apps_mcp_product_sku",
  "responses", "responses_api_metadata", "orchestrator", "cloud", "openai_base_url", "audio",
  "experimental_realtime_ws_base_url", "experimental_realtime_webrtc_call_base_url", "experimental_realtime_ws_model",
  "realtime", "experimental_realtime_ws_backend_prompt", "experimental_realtime_ws_startup_context",
  "experimental_realtime_start_instructions", "experimental_thread_store_endpoint", "experimental_thread_store",
  "projects", "web_search", "tools", "tool_suggest", "code_mode", "agents", "goals", "memories", "skills", "hooks",
  "plugins", "marketplaces", "features", "suppress_unstable_features_warning", "ghost_snapshot",
  "project_root_markers", "check_for_update_on_startup", "disable_paste_burst", "analytics", "feedback", "apps",
  "desktop", "otel", "windows", "notice", "experimental_compact_prompt_file", "experimental_use_unified_exec_tool",
  "oss_provider",
];

const secret = "secret-fixture-not-for-diagnostics";
const defaults = createDefaultConfig({ stateDir: "/tmp/nexora-codex-compat-test" });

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

describe("Codex config.toml inventory", () => {
  it("covers all 108 top-level keys exactly once: handled or recognised-unsupported", () => {
    expect(codexConfigTomlKeys).toHaveLength(108);
    expect(new Set(codexConfigTomlKeys).size).toBe(108);
    const handled = new Set(codexHandledTopLevelKeys);
    expect(handled.size).toBe(18);
    expect(codexUnsupportedTopLevelKeys.size).toBe(90);
    for (const key of handled) expect(codexUnsupportedTopLevelKeys.has(key)).toBe(false);
    const classified = new Set([...handled, ...codexUnsupportedTopLevelKeys]);
    expect([...classified].sort()).toEqual([...codexConfigTomlKeys].sort());
  });

  it("rejects every recognised-unsupported key with CONFIG_UNSUPPORTED_KEY, key name only", () => {
    for (const key of codexUnsupportedTopLevelKeys) {
      for (const parse of [
        () => parseConfigPatch({ [key]: secret }),
        () => parseConfigDocument({ schemaVersion: 1, [key]: secret }),
      ]) {
        const error = errorOf(parse);
        expect(error.code, key).toBe("CONFIG_UNSUPPORTED_KEY");
        expect(error.key).toBe(key);
        expect(error.message).not.toContain(secret);
        expect(error.message).not.toContain(key);
        expect(configFailureMessage(error)).toBe(`CONFIG_UNSUPPORTED_KEY key=${key}`);
      }
    }
  });

  it("keeps unknown keys, and nexora's own camelCase spellings of Codex keys, a plain CONFIG_INVALID", () => {
    for (const key of ["unknown", "mcpServers", "modelProviders", "Model", "approvalPolicy"]) {
      expect(codeOf(() => parseConfigPatch({ [key]: secret }))).toBe("CONFIG_INVALID");
    }
  });

  it("reports only names from the closed vocabulary", () => {
    for (const key of [secret, "model", "tui.statusLine", "mcp_servers.alpha.oauth", "mcp_servers.<id>.nope"]) {
      expect(isReportableUnsupportedKey(key)).toBe(false);
      expect(new ConfigError("CONFIG_UNSUPPORTED_KEY", key).key).toBeUndefined();
    }
    expect(new ConfigError("CONFIG_INVALID", "features").key).toBeUndefined();
    expect(configFailureMessage(new ConfigError("CONFIG_UNSUPPORTED_KEY", secret))).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(configFailureMessage(Object.assign(new ConfigError("CONFIG_UNSUPPORTED_KEY"), { key: secret }))).toBe("CONFIG_UNSUPPORTED_KEY");
  });
});

describe("approval_policy and sandbox_mode aliases", () => {
  it.each([
    ["on-request", "always"], ["on-failure", "on-risk"], ["untrusted", "always"],
  ] as const)("maps approval_policy %s onto approvalMode %s", (policy, mode) => {
    const resolved = resolveConfig({ defaults, user: parseConfigPatch({ approval_policy: policy }) });
    expect(resolved.config.approvalMode).toBe(mode);
    expect(resolved.origins.approvalMode).toEqual({ layer: "user" });
    // An alias and its canonical field may agree, never disagree.
    expect(resolveConfig({ defaults, user: parseConfigPatch({ approval_policy: policy, approvalMode: mode }) }).config.approvalMode).toBe(mode);
    const other = mode === "always" ? "on-risk" : "always";
    expect(codeOf(() => resolveConfig({ defaults, user: parseConfigPatch({ approval_policy: policy, approvalMode: other }) }))).toBe("CONFIG_INVALID");
  });

  it("never maps to a looser mode than Codex's own on-request", () => {
    // Codex runs sandboxed commands unprompted; nexora has no sandbox, so each alias asks at least as often.
    for (const policy of ["on-request", "on-failure", "untrusted"] as const) {
      const resolved = resolveConfig({ defaults, user: parseConfigPatch({ approval_policy: policy }) });
      expect(["always", "on-risk"]).toContain(resolved.config.approvalMode);
      expect(resolved.config.approvalMode).not.toBe("never");
    }
  });

  it.each(["never", { granular: { sandbox_approval: true, rules: true, mcp_elicitations: true } }])(
    "rejects approval_policy %j as an unsupported Codex value, not a typo",
    (value) => {
      const error = errorOf(() => parseConfigPatch({ approval_policy: value }));
      expect(error.code).toBe("CONFIG_UNSUPPORTED_KEY");
      expect(error.key).toBe("approval_policy");
      expect(configFailureMessage(error)).toBe("CONFIG_UNSUPPORTED_KEY key=approval_policy");
    },
  );

  it.each(["always", "on-risk", "", "ON-REQUEST", 1, null, [], { granular: 1, other: 2 }, {}])(
    "keeps approval_policy %j a plain CONFIG_INVALID",
    (value) => {
      expect(codeOf(() => parseConfigPatch({ approval_policy: value }))).toBe("CONFIG_INVALID");
    },
  );

  it("lets the project tighten approval via the alias but not widen the sandbox", () => {
    const user = parseConfigPatch({ sandbox_mode: "workspace-write", approval_policy: "on-failure" });
    expect(resolveConfig({ defaults, user, project: parseConfigPatch({ approval_policy: "untrusted" }) }).config.approvalMode).toBe("always");
    expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch({ sandbox_mode: "workspace-write" }) }))).toBe("CONFIG_POLICY_VIOLATION");
    expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch({ sandbox_mode: "danger-full-access" }) }))).toBe("CONFIG_POLICY_VIOLATION");
  });

  it("accepts the values that equal nexora's fixed behaviour and drops them", () => {
    const patch = parseConfigPatch({ approvals_reviewer: "user", web_search: "disabled", modelName: "m" });
    expect(patch).toEqual({ modelName: "m" });
    expect(parseConfigDocument({ schemaVersion: 1, approvals_reviewer: "user", web_search: "disabled" })).toEqual({});
    for (const [key, values] of [["approvals_reviewer", ["auto_review"]], ["web_search", ["cached", "indexed", "live"]]] as const) {
      for (const value of values) {
        const error = errorOf(() => parseConfigPatch({ [key]: value }));
        expect(error.code).toBe("CONFIG_UNSUPPORTED_KEY");
        expect(error.key).toBe(key);
      }
      expect(codeOf(() => parseConfigPatch({ [key]: "other" }))).toBe("CONFIG_INVALID");
    }
  });
});

describe("model, model_provider and model_context_window", () => {
  it("reads the Codex string `model` as the model id and keeps nexora's object form", () => {
    expect(parseConfigPatch({ model: "gpt-x" })).toEqual({ modelName: "gpt-x" });
    expect(parseConfigPatch({ model: "gpt-x", modelName: "gpt-x" })).toEqual({ modelName: "gpt-x" });
    expect(codeOf(() => parseConfigPatch({ model: "gpt-x", modelName: "other" }))).toBe("CONFIG_INVALID");
    expect(parseConfigPatch({ model: { provider: "deepseek", id: "chat" } })).toEqual({ model: { provider: "deepseek", id: "chat" } });
    for (const bad of ["", "x".repeat(129), "line\nbreak", 5, null, [], { provider: "deepseek" }]) {
      expect(codeOf(() => parseConfigPatch({ model: bad })), JSON.stringify(bad)).toBe("CONFIG_INVALID");
    }
    const resolved = resolveConfig({ defaults, user: parseConfigPatch({ model: "gpt-x" }) });
    expect(resolved.config.modelName).toBe("gpt-x");
    expect(resolved.config.model).toEqual({ provider: "scripted", id: "gpt-x" });
    expect(resolved.origins.modelName).toEqual({ layer: "user" });
  });

  it("combines model and model_provider, and lets model_provider alone re-point the current model", () => {
    const both = resolveConfig({ defaults, user: parseConfigPatch({ model: "chat", model_provider: "deepseek" }) });
    expect(both.config.model).toEqual({ provider: "deepseek", id: "chat" });
    expect(both.config.provider).toBe("openai");
    expect(both.origins["model.provider"]).toEqual({ layer: "user" });
    expect(both.origins["model.id"]).toEqual({ layer: "user" });
    expect("model_provider" in both.config).toBe(false);

    const layered = resolveConfig({
      defaults,
      user: parseConfigPatch({ model: "chat" }),
      cli: parseConfigPatch({ model_provider: "deepseek" }),
    });
    expect(layered.config.model).toEqual({ provider: "deepseek", id: "chat" });
    expect(layered.origins["model.provider"]).toEqual({ layer: "cli" });
    expect(layered.origins["model.id"]).toEqual({ layer: "user" });
  });

  it("requires model_provider to agree with an explicit provider selection", () => {
    expect(codeOf(() => parseConfigPatch({ model: { provider: "deepseek", id: "chat" }, model_provider: "other" }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ provider: "openai", model_provider: "deepseek" }))).toBe("CONFIG_INVALID");
    expect(parseConfigPatch({ provider: "openai", model_provider: "openai" })).toEqual({ provider: "openai", model_provider: "openai" });
    for (const bad of ["", "Deep", "a b", 3, null]) {
      expect(codeOf(() => parseConfigPatch({ model_provider: bad })), JSON.stringify(bad)).toBe("CONFIG_INVALID");
    }
  });

  it("keeps provider choice out of the project layer while allowing a bare model id", () => {
    expect(resolveConfig({ defaults, project: parseConfigPatch({ model: "gpt-x" }) }).config.modelName).toBe("gpt-x");
    // A bare id never changes where the model lives.
    const user = parseConfigPatch({ model: "chat", model_provider: "deepseek" });
    expect(resolveConfig({ defaults, user, project: parseConfigPatch({ model: "other" }) }).config.model)
      .toEqual({ provider: "deepseek", id: "other" });
    for (const project of [{ model_provider: "deepseek" }, { model: { provider: "deepseek", id: "chat" } }, { model: "x", model_provider: "deepseek" }]) {
      expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch(project) })), JSON.stringify(project)).toBe("CONFIG_POLICY_VIOLATION");
    }
  });

  it("maps model_context_window onto contextBudget and rejects disagreement or bad sizes", () => {
    expect(parseConfigPatch({ model_context_window: 64_000 })).toEqual({ contextBudget: { contextWindowTokens: 64_000 } });
    expect(parseConfigPatch({ model_context_window: 64_000, contextBudget: { contextWindowTokens: 64_000, compactAtRatio: 0.5 } }))
      .toEqual({ contextBudget: { contextWindowTokens: 64_000, compactAtRatio: 0.5 } });
    expect(codeOf(() => parseConfigPatch({ model_context_window: 64_000, contextBudget: { contextWindowTokens: 32_000 } }))).toBe("CONFIG_INVALID");
    for (const bad of [0, -1, 1.5, 1_048_577, "1000", null]) {
      expect(codeOf(() => parseConfigPatch({ model_context_window: bad })), JSON.stringify(bad)).toBe("CONFIG_INVALID");
    }
    // The existing reserve-versus-window rule still applies to the alias.
    expect(codeOf(() => parseConfigPatch({ model_context_window: 4_096, contextBudget: { reserveOutputTokens: 8_192 } }))).toBe("CONFIG_INVALID");
    const resolved = resolveConfig({ defaults, user: parseConfigPatch({ model_context_window: 64_000 }) });
    expect(resolved.config.contextBudget).toEqual({ ...defaults.contextBudget, contextWindowTokens: 64_000 });
    expect(resolved.origins["contextBudget.contextWindowTokens"]).toEqual({ layer: "user" });
    // The project may shrink its own budget exactly as it can through contextBudget.
    expect(resolveConfig({ defaults, project: parseConfigPatch({ model_context_window: 64_000 }) }).config.contextBudget.contextWindowTokens).toBe(64_000);
  });

  it("does not invent model_max_output_tokens: Codex has no such key", () => {
    expect(codeOf(() => parseConfigPatch({ model_max_output_tokens: 1_000 }))).toBe("CONFIG_INVALID");
  });
});

describe("mcp_servers", () => {
  const stdio = { command: "node", args: ["server.js"], env: { TOKEN_NAME: "value" } };

  it("maps stdio and http servers onto mcp.servers, sorted by name", () => {
    const patch = parseConfigPatch({
      mcp_servers: {
        zeta: { url: "https://example.test/mcp", http_headers: { "X-Team": "a" }, tool_timeout_sec: 45, enabled_tools: ["search"] },
        alpha: { ...stdio, read_only: true },
      },
    });
    expect(patch.mcp).toEqual({
      schemaVersion: 1,
      servers: [
        { kind: "stdio", name: "alpha", command: "node", args: ["server.js"], env: { TOKEN_NAME: "value" }, readOnly: true, timeoutMs: 30_000 },
        { kind: "http", name: "zeta", url: "https://example.test/mcp", headers: { "X-Team": "a" }, readOnly: false, timeoutMs: 45_000, tools: ["search"] },
      ],
    });
    expect("mcp_servers" in patch).toBe(false);
  });

  it("maps disabled_tools onto disabledTools", () => {
    const patch = parseConfigPatch({
      mcp_servers: { alpha: { ...stdio, disabled_tools: ["search", "get_editor_token"] } },
    });
    expect(patch.mcp?.servers[0]).toMatchObject({ name: "alpha", disabledTools: ["search", "get_editor_token"] });
  });

  it("is order independent for the effective revision and idempotent on re-parse", () => {
    const first = parseConfigPatch({ mcp_servers: { b: { command: "b" }, a: { command: "a" } } });
    const second = parseConfigPatch({ mcp_servers: { a: { command: "a" }, b: { command: "b" } } });
    expect(first).toEqual(second);
    expect(parseConfigPatch(first)).toEqual(first);
    expect(resolveConfig({ defaults, user: first }).revision).toBe(resolveConfig({ defaults, user: second }).revision);
  });

  it("drops disabled servers after validating them and omits mcp when none remain", () => {
    const patch = parseConfigPatch({ mcp_servers: { on: { command: "a" }, off: { command: "b", enabled: false } } });
    expect(patch.mcp?.servers.map((server) => server.name)).toEqual(["on"]);
    expect(parseConfigPatch({ mcp_servers: { off: { command: "b", enabled: false } } })).toEqual({});
    expect(parseConfigPatch({ mcp_servers: {} })).toEqual({});
    expect(codeOf(() => parseConfigPatch({ mcp_servers: { off: { enabled: false } } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ mcp_servers: { on: { command: "a", enabled: "no" } } }))).toBe("CONFIG_INVALID");
  });

  it("accepts required = true (already nexora's behaviour) and rejects required = false as unsupported", () => {
    expect(parseConfigPatch({ mcp_servers: { a: { command: "a", required: true } } }).mcp?.servers).toHaveLength(1);
    const error = errorOf(() => parseConfigPatch({ mcp_servers: { a: { command: "a", required: false } } }));
    expect(error.code).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(error.key).toBe("mcp_servers.<id>.required");
    expect(codeOf(() => parseConfigPatch({ mcp_servers: { a: { command: "a", required: "yes" } } }))).toBe("CONFIG_INVALID");
  });

  it("reports unsupported per-server fields by template name, never by the user's server name", () => {
    expect(codexUnsupportedMcpServerKeys.size).toBe(17);
    for (const field of codexUnsupportedMcpServerKeys) {
      const error = errorOf(() => parseConfigPatch({ mcp_servers: { "secret-server": { command: "a", [field]: secret } } }));
      expect(error.code, field).toBe("CONFIG_UNSUPPORTED_KEY");
      expect(error.key).toBe(`mcp_servers.<id>.${field}`);
      expect(configFailureMessage(error)).toBe(`CONFIG_UNSUPPORTED_KEY key=mcp_servers.<id>.${field}`);
      expect(configFailureMessage(error)).not.toContain("secret");
    }
  });

  it("rejects what the explicit MCP document parser rejects, and unknown fields", () => {
    const bad = [
      { Mixed: { command: "a" } }, { "9x": { command: "a" } }, { a: { command: "a", url: "https://example.test" } },
      { a: {} }, { a: { url: "http://remote.example.test/mcp" } }, { a: { command: "a", http_headers: { X: "1" } } },
      { a: { url: "https://example.test", args: ["x"] } }, { a: { command: "a", tool_timeout_sec: 0.5 } },
      { a: { command: "a", tool_timeout_sec: 121 } }, { a: { command: "a", tool_timeout_sec: "5" } },
      { a: { command: "a", enabled_tools: [] } }, { a: { command: "a", disabled_tools: [] } }, { a: { command: "a", surprise: true } }, { a: "node" }, [],
      { a: { command: "a", env: { "bad-name": "x" } } },
    ];
    for (const value of bad) {
      expect(codeOf(() => parseConfigPatch({ mcp_servers: JSON.parse(JSON.stringify(value)) as unknown })), JSON.stringify(value)).toBe("CONFIG_INVALID");
    }
    // JSON.parse creates a real own "__proto__" key, unlike an object literal.
    expect(codeOf(() => parseConfigPatch({ mcp_servers: JSON.parse('{"__proto__":{"command":"a"}}') as unknown }))).toBe("CONFIG_INVALID");
    const nine = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`s${index}`, { command: "a" }]));
    expect(codeOf(() => parseConfigPatch({ mcp_servers: nine }))).toBe("CONFIG_INVALID");
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`s${index}`, { command: "a" }]));
    expect(codeOf(() => parseConfigPatch({ mcp_servers: many }))).toBe("CONFIG_INVALID");
  });

  it("requires mcp and mcp_servers to agree when both appear", () => {
    const mcp = { servers: [{ name: "alpha", command: "node", args: ["server.js"], env: { TOKEN_NAME: "value" } }] };
    expect(parseConfigPatch({ mcp, mcp_servers: { alpha: stdio } }).mcp?.servers).toHaveLength(1);
    expect(codeOf(() => parseConfigPatch({ mcp, mcp_servers: { alpha: { ...stdio, args: ["other.js"] } } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ mcp, mcp_servers: { beta: stdio } }))).toBe("CONFIG_INVALID");
  });

  it("never lets the project layer start servers, and does not freeze or alias the caller's input", () => {
    const table = { alpha: { command: "node", args: ["x"] } };
    expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch({ mcp_servers: table }) }))).toBe("CONFIG_POLICY_VIOLATION");
    expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch({ mcp_servers: {} }) }))).toBeUndefined();
    const resolved = resolveConfig({ defaults, user: parseConfigPatch({ mcp_servers: table }) });
    expect(resolved.config.mcp?.servers[0]).toMatchObject({ name: "alpha", kind: "stdio", command: "node" });
    expect(Object.isFrozen(table)).toBe(false);
    expect(Object.isFrozen(table.alpha.args)).toBe(false);
    table.alpha.args.push("y");
    expect(resolved.config.mcp?.servers[0]).toMatchObject({ args: ["x"] });
  });

  it("publishes the table in the schema it advertises", () => {
    const properties = (configSchema as unknown as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(properties["mcp_servers"]).toMatchObject({ type: "object", maxProperties: 16 });
    expect(properties["model"]).toMatchObject({ oneOf: [{ type: "object" }, { type: "string" }] });
    expect(properties["approval_policy"]).toMatchObject({ enum: ["on-request", "on-failure", "untrusted"] });
    expect(properties["model_context_window"]).toMatchObject({ type: "integer", minimum: 1, maximum: 1_048_576 });
  });
});

describe("tui", () => {
  it("accepts Codex's status_line spelling and requires it to agree with statusLine", () => {
    expect(parseConfigPatch({ tui: { status_line: ["model", "context-used"] } })).toEqual({ tui: { statusLine: ["model", "context-used"] } });
    expect(parseConfigPatch({ tui: { status_line: ["model"], statusLine: ["model"] } })).toEqual({ tui: { statusLine: ["model"] } });
    expect(codeOf(() => parseConfigPatch({ tui: { status_line: ["model"], statusLine: ["provider"] } }))).toBe("CONFIG_INVALID");
    // The entry vocabulary stays nexora's: an unknown entry is a typo, not an unsupported Codex key.
    expect(codeOf(() => parseConfigPatch({ tui: { status_line: ["model-with-reasoning"] } }))).toBe("CONFIG_INVALID");
    expect(codeOf(() => parseConfigPatch({ tui: { status_line: ["model", "model"] } }))).toBe("CONFIG_INVALID");
    expect(resolveConfig({ defaults, project: parseConfigPatch({ tui: { status_line: ["model"] } }) }).config.tui).toEqual({ statusLine: ["model"] });
  });

  it("accepts Codex's alternate_screen switch", () => {
    expect(parseConfigPatch({ tui: { alternate_screen: false } })).toEqual({ tui: { alternateScreen: false } });
    expect(parseConfigPatch({ tui: { alternate_screen: true } })).toEqual({ tui: { alternateScreen: true } });
    expect(resolveConfig({ defaults, user: parseConfigPatch({ tui: { alternate_screen: false } }) }).config.tui)
      .toEqual({ alternateScreen: false });
    expect(codeOf(() => parseConfigPatch({ tui: { alternate_screen: "no" } }))).toBe("CONFIG_INVALID");
  });

  it("reports every other recognised Codex tui key as unsupported and unknown ones as invalid", () => {
    expect(codexUnsupportedTuiKeys.size).toBe(35);
    for (const key of codexUnsupportedTuiKeys) {
      const error = errorOf(() => parseConfigPatch({ tui: { [key]: secret } }));
      expect(error.code, key).toBe("CONFIG_UNSUPPORTED_KEY");
      expect(error.key).toBe(`tui.${key}`);
    }
    expect(codeOf(() => parseConfigPatch({ tui: { surprise: true } }))).toBe("CONFIG_INVALID");
  });
});

describe("compatibility with existing layered behaviour", () => {
  it("keeps sandbox_mode and network_access aliases and the consent rules", () => {
    expect(resolveConfig({ defaults, user: parseConfigPatch({ sandbox_mode: "workspace-write" }) }).config.permissionProfile).toBe("workspace-write");
    expect(codeOf(() => resolveConfig({ defaults, project: parseConfigPatch({ network_access: true }) }))).toBe("CONFIG_POLICY_VIOLATION");
    // Codex's own network switch lives under sandbox_workspace_write and means something else.
    expect(errorOf(() => parseConfigPatch({ sandbox_workspace_write: { network_access: true } })).key).toBe("sandbox_workspace_write");
  });

  it("refuses to treat Codex's path-based project trust as nexora trust", () => {
    const error = errorOf(() => parseConfigPatch({ projects: { "/work/repo": { trust_level: "trusted" } } }));
    expect(error.code).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(error.key).toBe("projects");
  });

  it("refuses the keys Codex itself strips from project config rather than ignoring them", () => {
    // `profile` / `profiles` are on Codex's denylist too, but nexora implements them (ADR-0046).
    for (const key of ["openai_base_url", "chatgpt_base_url", "model_providers", "notify", "otel"]) {
      expect(codeOf(() => parseConfigPatch({ [key]: secret })), key).toBe("CONFIG_UNSUPPORTED_KEY");
    }
  });
});
