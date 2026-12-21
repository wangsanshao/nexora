import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadConfigFiles } from "../../src/adapters/config/config-files.js";
import { trustProjectConfig } from "../../src/adapters/config/trust-store.js";
import { ConfigError } from "../../src/application/config/schema.js";
import { hashCanonicalJson } from "../../src/domain/canonical-hash.js";
import type { JsonValue } from "../../src/domain/json-value.js";
import { runConfigCommand } from "../../src/cli/commands/config.js";
import { configFailureMessage, parseConfigurationArgs, readCliConfiguration, requireRunnableConfiguration } from "../../src/cli/configuration.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-provider-config-"));
  roots.push(root);
  const homeDirectory = path.join(root, "home");
  const workspaceRoot = path.join(root, "workspace");
  mkdirSync(homeDirectory, { mode: 0o700 });
  mkdirSync(workspaceRoot, { mode: 0o700 });
  return { homeDirectory, workspaceRoot, environment: {} as Record<string, string | undefined> };
}

function writeConfig(root: string, patch: object, privateFile = false): void {
  mkdirSync(path.join(root, ".nexora"), { recursive: true, mode: privateFile ? 0o700 : 0o755 });
  writeFileSync(path.join(root, ".nexora", "config.jsonc"), JSON.stringify({ schemaVersion: 1, ...patch }), { mode: privateFile ? 0o600 : 0o644 });
}

function read(options: ReturnType<typeof fixture>, args: readonly string[] = [], mode: "config" | "exec" | "tui" | "app-server" = "exec") {
  return readCliConfiguration(["--workspace", options.workspaceRoot, ...args], mode, options);
}

describe("provider configuration and invocation-only consent", () => {
  it("defaults to scripted without authorizing network and preserves strict scripted models", () => {
    const options = fixture();
    for (const mode of ["exec", "tui", "app-server"] as const) {
      const configuration = read(options, [], mode);
      expect(configuration.config.provider).toBe("scripted");
      expect(configuration.allowModelNetwork).toBe(false);
      expect(configuration.origins.provider).toEqual({ layer: "defaults" });
      expect(() => requireRunnableConfiguration(configuration, mode)).not.toThrow();
      expect(() => requireRunnableConfiguration(read(options, ["--model", "fixture-model"], mode), mode))
        .toThrow("configured_model_not_supported_by_scripted_surface");
    }
    expect(readdirSync(options.homeDirectory)).toEqual([]);
    expect(readdirSync(options.workspaceRoot)).toEqual([]);
  });

  it("removes provider/network options from remaining args and excludes consent from config and hash", () => {
    expect(parseConfigurationArgs(["--provider", "openai", "--allow-model-network", "--model", "fixture-model", "hello"]))
      .toMatchObject({ args: ["hello"], patch: { provider: "openai", modelName: "fixture-model" }, allowModelNetwork: true });
    const options = fixture();
    const denied = read(options, ["--provider", "openai", "--model", "fixture-model"]);
    const allowed = read(options, ["--provider", "openai", "--model", "fixture-model", "--allow-model-network"]);
    expect(allowed.config).not.toHaveProperty("allowModelNetwork");
    expect(allowed.origins).not.toHaveProperty("allowModelNetwork");
    expect(allowed.revision).toBe(denied.revision);
    expect(allowed.config.permissionProfile).toBe("untrusted");
    expect(allowed.config.approvalMode).toBe("on-risk");
    expect(() => requireRunnableConfiguration(denied, "exec")).toThrow("model_network_not_allowed");
    expect(() => requireRunnableConfiguration(allowed, "exec")).not.toThrow();
    expect(() => requireRunnableConfiguration(read(options, ["--model", "fixture-model", "--allow-model-network"]), "exec"))
      .toThrow("configured_model_not_supported_by_scripted_surface");
  });

  it.each(["exec", "tui", "app-server"] as const)("requires an explicit non-scripted model for OpenAI on %s", (mode) => {
    const options = fixture();
    for (const args of [[], ["--model", "fake-exec-model"], ["--model", "scripted-chat"], ["--model", "   "]]) {
      expect(() => requireRunnableConfiguration(read(options, ["--provider", "openai", "--allow-model-network", ...args], mode), mode))
        .toThrow("openai_model_required");
    }
    expect(() => requireRunnableConfiguration(read(options, ["--provider", "openai", "--model", "fixture-model", "--allow-model-network"], mode), mode))
      .not.toThrow();
  });

  it("validates bounded model strings without restricting future IDs or looking them up remotely", () => {
    const options = fixture();
    for (const mode of ["exec", "tui", "app-server"] as const) {
      for (const model of ["   ", "\u00a0", "fake-exec-model", "scripted-chat"]) {
        expect(() => requireRunnableConfiguration(read(options, ["--provider", "openai", "--model", model, "--allow-model-network"], mode), mode))
          .toThrow("openai_model_required");
      }
      for (const model of ["", "x".repeat(129), "bad\n", "bad\u007f", "bad\u0085"]) {
        expect(() => read(options, ["--provider", "openai", "--model", model, "--allow-model-network"], mode)).toThrow(ConfigError);
      }
      for (const model of ["fixture-model", "fixture.model_1:revision", "x".repeat(128), "gpt-test/other", "white space", "模型-未来版本",
        " fixture-model", "fixture-model ", "-fixture-model", "fixture-model?variant=fixture"]) {
        const configuration = read(options, ["--provider", "openai", "--model", model, "--allow-model-network"], mode);
        expect(configuration.config.modelName).toBe(model);
        expect(() => requireRunnableConfiguration(configuration, mode)).not.toThrow();
        expect(configuration.config.modelName).toBe(model);
        expect(configuration.origins.modelName).toEqual({ layer: "cli" });
      }
    }
    expect(readdirSync(options.homeDirectory)).toEqual([]);
    expect(readdirSync(options.workspaceRoot)).toEqual([]);
  });

  it("accepts user and environment provider/model selection without granting consent", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { provider: "openai", modelName: "user-fixture-model" }, true);
    const user = read(options);
    expect(user.config).toMatchObject({ provider: "openai", modelName: "user-fixture-model" });
    expect(user.origins.provider).toEqual({ layer: "user" });
    expect(() => requireRunnableConfiguration(user, "exec")).toThrow("model_network_not_allowed");
    options.environment = { NEXORA_PROVIDER: "openai", NEXORA_MODEL: "env-fixture-model", NEXORA_ALLOW_MODEL_NETWORK: "true" };
    const environment = read(options);
    expect(environment.origins.provider).toEqual({ layer: "environment" });
    expect(environment.config.modelName).toBe("env-fixture-model");
    expect(environment.allowModelNetwork).toBe(false);
    expect(() => requireRunnableConfiguration(environment, "exec")).toThrow("model_network_not_allowed");
    expect(() => requireRunnableConfiguration(read(options, ["--allow-model-network"]), "exec")).not.toThrow();
    expect(read(options, ["--provider", "scripted", "--model", "fake-exec-model"]).origins.provider).toEqual({ layer: "cli" });
  });

  it("does not hide an invalid user provider under fake CLI selection, while persisted consent stays valid", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { provider: "unsupported-secret-fixture" }, true);
    expect(() => read(options, ["--provider", "scripted", "--fake", "hello"])).toThrow(ConfigError);
    writeConfig(options.homeDirectory, { provider: "openai", modelName: "user-fixture-model", allowModelNetwork: true }, true);
    const fake = read(options, ["--provider", "scripted", "--fake", "hello"]);
    expect(fake.config).toMatchObject({ provider: "scripted", modelName: "fake-exec-model" });
    expect(fake.allowModelNetwork).toBe(true);
    expect(() => requireRunnableConfiguration(fake, "exec")).not.toThrow();
  });

  it("persists network consent from the user config without entering the effective config or revision", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { provider: "openai", modelName: "user-fixture-model" }, true);
    const without = read(options);
    writeConfig(options.homeDirectory, { provider: "openai", modelName: "user-fixture-model", allowModelNetwork: true }, true);
    const withConsent = read(options);
    expect(without.allowModelNetwork).toBe(false);
    expect(withConsent.allowModelNetwork).toBe(true);
    expect(withConsent.config).not.toHaveProperty("allowModelNetwork");
    expect(withConsent.origins).not.toHaveProperty("allowModelNetwork");
    expect(withConsent.revision).toBe(without.revision);
    expect(() => requireRunnableConfiguration(without, "exec")).toThrow("model_network_not_allowed");
    expect(() => requireRunnableConfiguration(withConsent, "exec")).not.toThrow();
  });

  it("refuses network consent from a project config even when it is trusted", () => {
    const options = fixture();
    writeConfig(options.workspaceRoot, { allowModelNetwork: true });
    expect(() => read(options)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    const identity = loadConfigFiles(options).projectIdentity!;
    trustProjectConfig({ workspaceRoot: options.workspaceRoot, expectedHash: identity.hash, homeDirectory: options.homeDirectory });
    expect(() => read(options)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    writeConfig(options.workspaceRoot, { network_access: true });
    expect(() => read(options)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
  });

  it("maps Codex-style sandbox_mode and approval_policy aliases onto the canonical policy fields", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, {
      sandbox_mode: "workspace-write", approval_policy: "on-request",
    }, true);
    const configuration = read(options);
    expect(configuration.config.permissionProfile).toBe("workspace-write");
    expect(configuration.config.approvalMode).toBe("always");
    expect(configuration.origins.permissionProfile).toEqual({ layer: "user" });
    expect(configuration.origins.approvalMode).toEqual({ layer: "user" });
    writeConfig(options.homeDirectory, { sandbox_mode: "read-only", approval_policy: "on-failure" }, true);
    const moderate = read(options);
    expect(moderate.config.permissionProfile).toBe("untrusted");
    expect(moderate.config.approvalMode).toBe("on-risk");
  });

  it("rejects conflicting alias and canonical policy fields and the unsupported approval_policy never", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { sandbox_mode: "workspace-write", permissionProfile: "untrusted" }, true);
    expect(() => read(options)).toThrow(ConfigError);
    writeConfig(options.homeDirectory, { approval_policy: "on-request", approvalMode: "on-risk" }, true);
    expect(() => read(options)).toThrow(ConfigError);
    writeConfig(options.homeDirectory, { approval_policy: "never" }, true);
    expect(() => read(options)).toThrow(ConfigError);
  });

  it("reads a Codex-spelled user config end to end and keeps origins and the revision stable", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, {
      model: "user-fixture-model", model_context_window: 64_000, approval_policy: "untrusted", sandbox_mode: "read-only",
      approvals_reviewer: "user", web_search: "disabled", tui: { status_line: ["model", "context-used"] },
      mcp_servers: { alpha: { command: "node", args: ["server.js"], tool_timeout_sec: 20, enabled_tools: ["search"] } },
    }, true);
    const configuration = read(options, [], "config");
    expect(configuration.config).toMatchObject({
      modelName: "user-fixture-model", approvalMode: "always", permissionProfile: "untrusted",
      contextBudget: { contextWindowTokens: 64_000 }, tui: { statusLine: ["model", "context-used"] },
      mcp: { servers: [{ name: "alpha", kind: "stdio", command: "node", timeoutMs: 20_000, tools: ["search"] }] },
    });
    expect(configuration.origins.modelName).toEqual({ layer: "user" });
    expect(configuration.origins["contextBudget.contextWindowTokens"]).toEqual({ layer: "user" });
    // The same settings spelled the nexora way produce the same effective configuration.
    writeConfig(options.homeDirectory, {
      modelName: "user-fixture-model", contextBudget: { contextWindowTokens: 64_000 }, approvalMode: "always",
      permissionProfile: "untrusted", tui: { statusLine: ["model", "context-used"] },
      mcp: { servers: [{ name: "alpha", command: "node", args: ["server.js"], timeoutMs: 20_000, tools: ["search"] }] },
    }, true);
    expect(read(options, [], "config").revision).toBe(configuration.revision);
  });

  it("refuses recognised Codex keys it cannot honour instead of ignoring them, from any file", () => {
    const options = fixture();
    for (const patch of [
      { features: { fast: true } },
      { approval_policy: "never" },
      { projects: { "/work": { trust_level: "trusted" } } },
      { mcp_servers: { alpha: { command: "node", oauth: { client_id: "x" } } } },
    ]) {
      writeConfig(options.homeDirectory, patch, true);
      expect(() => read(options), JSON.stringify(patch)).toThrow(ConfigError);
    }
  });

  it("never lets a trusted project config choose providers or start MCP servers, but accepts a bare model id", () => {
    const options = fixture();
    for (const patch of [
      { mcp_servers: { alpha: { command: "node" } } },
      { model_provider: "deepseek" },
      { model: { provider: "deepseek", id: "chat" } },
    ]) {
      writeConfig(options.workspaceRoot, patch);
      trustProjectConfig({
        workspaceRoot: options.workspaceRoot, expectedHash: loadConfigFiles(options).projectIdentity!.hash,
        homeDirectory: options.homeDirectory,
      });
      expect(() => read(options), JSON.stringify(patch)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    }
    writeConfig(options.workspaceRoot, { model: "project-fixture-model" });
    trustProjectConfig({
      workspaceRoot: options.workspaceRoot, expectedHash: loadConfigFiles(options).projectIdentity!.hash,
      homeDirectory: options.homeDirectory,
    });
    const configuration = read(options);
    expect(configuration.config.modelName).toBe("project-fixture-model");
    expect(configuration.config.provider).toBe("scripted");
    expect(configuration.origins.modelName).toEqual({ layer: "project" });
  });

  it("reports an unsupported Codex key by name only", () => {
    expect(configFailureMessage(new ConfigError("CONFIG_UNSUPPORTED_KEY", "features"))).toBe("CONFIG_UNSUPPORTED_KEY key=features");
    expect(configFailureMessage(new ConfigError("CONFIG_UNSUPPORTED_KEY", "tui.theme"))).toBe("CONFIG_UNSUPPORTED_KEY key=tui.theme");
    expect(configFailureMessage(new ConfigError("CONFIG_UNSUPPORTED_KEY", "secret-model-fixture"))).toBe("CONFIG_UNSUPPORTED_KEY");
    expect(configFailureMessage(new ConfigError("CONFIG_UNSUPPORTED_KEY"))).toBe("CONFIG_UNSUPPORTED_KEY");
  });

  it("maps the Codex network_access alias onto MCP network consent and rejects conflicts", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { network_access: true }, true);
    expect(read(options).allowMcpNetwork).toBe(true);
    writeConfig(options.homeDirectory, { allowMcpNetwork: true, network_access: false }, true);
    expect(() => read(options)).toThrow(ConfigError);
  });

  it("persists web search consent in the user layer only, and a project config cannot grant it", () => {
    const options = fixture();
    expect(read(options).allowWebSearch).toBe(false);
    // The user layer may persist consent (like allowMcpNetwork); it never
    // enters the effective config, its origins, or the revision hash.
    writeConfig(options.homeDirectory, { allowWebSearch: true }, true);
    const persisted = read(options);
    expect(persisted.allowWebSearch).toBe(true);
    expect(persisted.config).not.toHaveProperty("allowWebSearch");
    expect(persisted.origins).not.toHaveProperty("allowWebSearch");
    expect(persisted.revision).toBe(read(fixture()).revision);

    const flag = fixture();
    const allowed = read(flag, ["--allow-web-search"]);
    expect(allowed.allowWebSearch).toBe(true);
    expect(allowed.config).not.toHaveProperty("allowWebSearch");
    expect(allowed.origins).not.toHaveProperty("allowWebSearch");

    // A project config can never grant it.
    const project = fixture();
    writeConfig(project.workspaceRoot, { allowWebSearch: true });
    expect(() => read(project)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
  });

  it.each(["", "OPENAI", " openai", "openai\n", "unsupported-secret-fixture"])("rejects invalid env provider even under a valid CLI override (%j)", (provider) => {
    const options = fixture();
    options.environment.NEXORA_PROVIDER = provider;
    expect(() => read(options, ["--provider", "scripted", "--fake", "hello"])).toThrow(ConfigError);
  });

  it("keeps fake offline while retaining invalid-layer and untrusted-project guards", () => {
    const options = fixture();
    options.environment = { NEXORA_PROVIDER: "openai", NEXORA_MODEL: "invalid\nmodel" };
    expect(() => read(options, ["--fake", "hello"])).toThrow(ConfigError);
    options.environment = { NEXORA_PROVIDER: "openai", NEXORA_MODEL: "env-fixture-model" };
    writeConfig(options.workspaceRoot, { modelName: "project-fixture-model" });
    const configuration = read(options, ["--fake", "--allow-model-network", "hello"]);
    expect(configuration.config).toMatchObject({ provider: "scripted", modelName: "fake-exec-model" });
    expect(() => requireRunnableConfiguration(configuration, "exec")).toThrow("project_config_untrusted");
  });

  it.each(["scripted", "openai"] as const)("rejects project provider %s regardless of trust and CLI masking", (provider) => {
    const options = fixture();
    writeConfig(options.workspaceRoot, { provider });
    for (const trusted of [false, true]) {
      if (trusted) {
        const loaded = loadConfigFiles(options);
        trustProjectConfig({ ...options, expectedHash: loaded.projectIdentity!.hash });
        expect(loadConfigFiles(options).trust).toBe("trusted");
      }
      expect(() => read(options, ["--provider", "scripted", "--fake", "hello"]))
        .toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    }
  });

  it("forces fake provider/model at CLI origin and rehashes configured OpenAI values", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { provider: "openai", modelName: "user-fixture-model" }, true);
    options.environment = { NEXORA_PROVIDER: "openai", NEXORA_MODEL: "env-fixture-model" };
    const configured = read(options);
    const fake = read(options, ["--fake", "hello"]);
    expect(fake.config).toMatchObject({ provider: "scripted", modelName: "fake-exec-model" });
    expect(fake.origins.provider).toEqual({ layer: "cli" });
    expect(fake.origins.modelName).toEqual({ layer: "cli" });
    expect(fake.revision).not.toBe(configured.revision);
    expect(fake.revision).toBe(hashCanonicalJson(fake.config as unknown as JsonValue));
    expect(() => requireRunnableConfiguration(fake, "exec")).not.toThrow();
    expect(() => read(options, ["--fake", "--provider", "openai", "hello"])).toThrow("fake_provider_conflict");
    expect(() => read(options, ["--fake", "--model", "scripted-chat", "hello"])).toThrow("fake_model_conflict");
    expect(() => read(options, ["--fake", "--model", "secret-model-fixture", "hello"])).toThrow("fake_model_conflict");
    expect(() => requireRunnableConfiguration(read(options, ["--fake", "--provider", "scripted", "--model", "fake-exec-model", "hello"]), "exec"))
      .not.toThrow();
  });

  it("forces dangerous-host-access for --allow-node-exec and conflicts with a lower sandbox", () => {
    const options = fixture();

    const nodeExec = read(options, ["--allow-node-exec"]);
    expect(nodeExec.config.permissionProfile).toBe("dangerous-host-access");
    expect(nodeExec.args).toContain("--allow-node-exec");
    expect(() => requireRunnableConfiguration(nodeExec, "exec")).not.toThrow();

    // The flag implies the host-access tier; a lower explicit tier is a conflict.
    expect(() => read(options, ["--allow-node-exec", "--sandbox", "workspace-write"])).toThrow("allow_node_exec_sandbox_conflict");
    expect(() => read(options, ["--allow-node-exec", "--sandbox", "read-only"])).toThrow("allow_node_exec_sandbox_conflict");
    // An explicit full-access tier agrees with the flag.
    expect(read(options, ["--allow-node-exec", "--sandbox", "danger-full-access"]).config.permissionProfile).toBe("dangerous-host-access");

    // Both write and process flags keep the higher host-access tier.
    expect(read(options, ["--allow-apply-patch", "--allow-node-exec"]).config.permissionProfile).toBe("dangerous-host-access");
  });

  it("rejects OpenAI scripted tool calls before provider startup", () => {
    const options = fixture();
    const configuration = read(options, ["--provider", "openai", "--model", "fixture-model", "--allow-model-network", "--scripted-tool-call"]);
    expect(() => requireRunnableConfiguration(configuration, "exec")).toThrow("openai_scripted_options_conflict");
  });

  it("requires an explicit durability acknowledgement before OpenAI write tools", () => {
    const options = fixture();
    const base = ["--provider", "openai", "--model", "fixture-model", "--allow-model-network", "--allow-apply-patch"];

    const without = read(options, base);
    expect(() => requireRunnableConfiguration(without, "exec"))
      .toThrow("openai_write_tools_require_durability_acceptance (write tools require --accept-process-crash-durability)");
    expect(without.durabilityAcceptance).toBe(false);

    const accepted = read(options, [...base, "--accept-process-crash-durability"]);
    expect(accepted.durabilityAcceptance).toBe(true);
    expect(accepted.config.permissionProfile).toBe("workspace-write");
    expect(accepted.args).not.toContain("--accept-process-crash-durability");
    expect(() => requireRunnableConfiguration(accepted, "exec")).not.toThrow();
  });

  it("parses --dangerously-bypass-approvals (and its Codex alias) as invocation consent that is never persisted", () => {
    expect(parseConfigurationArgs(["--dangerously-bypass-approvals", "hello"]))
      .toMatchObject({ args: ["hello"], dangerouslyBypassApprovals: true });
    expect(parseConfigurationArgs(["--dangerously-bypass-approvals-and-sandbox", "hello"]))
      .toMatchObject({ args: ["hello"], dangerouslyBypassApprovals: true });

    const options = fixture();
    const without = read(options);
    const withBypass = read(options, ["--dangerously-bypass-approvals"]);
    expect(without.dangerouslyBypassApprovals).toBe(false);
    expect(withBypass.dangerouslyBypassApprovals).toBe(true);
    // Consent never reaches the effective config, its origins, or the revision.
    expect(withBypass.config).not.toHaveProperty("dangerouslyBypassApprovals");
    expect(withBypass.origins).not.toHaveProperty("dangerouslyBypassApprovals");
    expect(withBypass.revision).toBe(without.revision);
    // The policy forcing happens at wiring time, not in the effective config.
    expect(withBypass.config.permissionProfile).toBe(without.config.permissionProfile);
    expect(withBypass.config.approvalMode).toBe(without.config.approvalMode);
    expect(withBypass.args).not.toContain("--dangerously-bypass-approvals");
  });

  it("rejects duplicate bypass flags and cannot be triggered by a project config", () => {
    for (const args of [
      ["--dangerously-bypass-approvals", "--dangerously-bypass-approvals"],
      ["--dangerously-bypass-approvals", "--dangerously-bypass-approvals-and-sandbox"],
    ]) {
      expect(() => parseConfigurationArgs(args)).toThrow(ConfigError);
    }
    const options = fixture();
    // The flag has no config key at all; a project cannot grant it.
    writeConfig(options.workspaceRoot, { dangerouslyBypassApprovals: true });
    expect(() => read(options)).toThrow(ConfigError);
  });

  it.each([
    { args: ["--provider"] }, { args: ["--provider", "OpenAI"] }, { args: ["--provider", "--allow-model-network"] },
    { args: ["--provider", "scripted", "--provider", "openai"] },
    { args: ["--allow-model-network", "--allow-model-network"] },
    { args: ["--model", "fixture-model", "--model", "fixture-model"] },
  ])("fails closed on malformed or duplicate provider/consent arguments %#", ({ args }) => {
    expect(() => parseConfigurationArgs(args)).toThrow(ConfigError);
  });

  it("only emits fixed safe configuration diagnostics, never model or exception content", () => {
    const options = fixture();
    for (const args of [["--model", "secret-model-fixture"], ["--fake", "--model", "secret-model-fixture"]]) {
      try {
        requireRunnableConfiguration(read(options, args), "exec");
        expect.fail("expected configuration failure");
      } catch (error) {
        expect(configFailureMessage(error)).not.toContain("secret-model-fixture");
        expect(configFailureMessage(error)).toMatch(/^(?:configured_model_not_supported_by_scripted_surface|fake_model_conflict)$/);
      }
    }
    expect(configFailureMessage(new Error("openai_model_required secret-fixture"))).toBe("configuration_unavailable");
    expect(configFailureMessage(new Error("secret-fixture", { cause: new Error("model_network_not_allowed") }))).toBe("configuration_unavailable");
    expect(configFailureMessage(Object.assign(new ConfigError(), { code: "secret-fixture" }))).toBe("configuration_unavailable");
    // The durability-acceptance code ships a hard-coded readable suffix; only that
    // exact fixed message is echoed, never a user-influenced variant.
    expect(configFailureMessage(new Error("openai_write_tools_require_durability_acceptance (write tools require --accept-process-crash-durability)")))
      .toBe("openai_write_tools_require_durability_acceptance (write tools require --accept-process-crash-durability)");
    expect(configFailureMessage(new Error("openai_write_tools_require_durability_acceptance secret-fixture"))).toBe("configuration_unavailable");
  });

  it("config read accepts OpenAI selection without requiring consent and schema exposes the provider enum", async () => {
    const options = fixture();
    let stdout = "";
    let stderr = "";
    const io = { stdout: { write: (text: string) => { stdout += text; } }, stderr: { write: (text: string) => { stderr += text; } } };
    expect(await runConfigCommand(["read", "--provider", "openai", "--model", "fixture-model"], io, options.workspaceRoot, options)).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ provider: "openai", modelName: "fixture-model", origins: { provider: { layer: "cli" } } });
    expect(JSON.parse(stdout)).toMatchObject({ allowModelNetwork: false, allowMcpNetwork: false });
    expect(stderr).toBe("");
    stdout = "";
    expect(await runConfigCommand(["schema"], io, options.workspaceRoot, options)).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ properties: { provider: { enum: ["scripted", "openai"] } } });
    expect(readdirSync(options.homeDirectory)).toEqual([]);
    expect(readdirSync(options.workspaceRoot)).toEqual([]);
  });

  it("reads commands.codexPrompts from the user config, reports it, and refuses it from a trusted project", async () => {
    const options = fixture();
    expect(read(options).config.commands).toBeUndefined();

    writeConfig(options.homeDirectory, { commands: { codexPrompts: false } }, true);
    const configuration = read(options);
    expect(configuration.config.commands).toEqual({ codexPrompts: false });
    expect(configuration.origins["commands.codexPrompts"]).toEqual({ layer: "user" });
    let stdout = "";
    const io = { stdout: { write(text: string) { stdout += text; return true; } }, stderr: { write() { return true; } } };
    expect(await runConfigCommand(["read"], io, options.workspaceRoot, options)).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ commands: { codexPrompts: false }, origins: { "commands.codexPrompts": { layer: "user" } } });

    // A project may not set it, so reading fails whether or not the project is trusted.
    writeConfig(options.workspaceRoot, { commands: { codexPrompts: true } });
    expect(() => read(options)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    const identity = loadConfigFiles({ workspaceRoot: options.workspaceRoot, homeDirectory: options.homeDirectory }).projectIdentity!;
    trustProjectConfig({ workspaceRoot: options.workspaceRoot, expectedHash: identity.hash, homeDirectory: options.homeDirectory });
    expect(() => read(options)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    expect(configFailureMessage(new ConfigError("CONFIG_POLICY_VIOLATION"))).toBe("CONFIG_POLICY_VIOLATION");
  });

  it("reads MCP servers from the user config and reports them without values", async () => {
    const options = fixture();
    writeConfig(options.homeDirectory, {
      mcp: {
        servers: [
          { name: "local", command: "/usr/local/bin/secret-agent", args: ["--token", "fixture-secret"], env: { API_TOKEN: "fixture-secret" }, readOnly: true },
          { name: "remote", url: "https://secret.example.invalid/mcp", headers: { authorization: "Bearer fixture-secret" }, readOnly: true },
        ],
      },
    }, true);
    const configuration = read(options);
    expect(configuration.config.mcp?.servers.map((server) => server.name)).toEqual(["local", "remote"]);
    expect(configuration.origins["mcp.servers"]).toEqual({ layer: "user" });

    let stdout = "";
    const io = { stdout: { write(text: string) { stdout += text; return true; } }, stderr: { write() { return true; } } };
    expect(await runConfigCommand(["read"], io, options.workspaceRoot, options)).toBe(0);
    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(report).toMatchObject({ schemaVersion: 1, mcp: { servers: [
      { name: "local", kind: "stdio", readOnly: true, environmentNames: ["API_TOKEN"] },
      { name: "remote", kind: "http", readOnly: true, headerNames: ["authorization"] },
    ] } });
    // Commands, URLs, environment values and header values never reach stdout.
    expect(stdout).not.toContain("fixture-secret");
    expect(stdout).not.toContain("secret-agent");
    expect(stdout).not.toContain("secret.example.invalid");
  });

  it("refuses MCP servers from a project config even when it is trusted", () => {
    const options = fixture();
    writeConfig(options.workspaceRoot, { mcp: { servers: [{ name: "local", command: "node" }] } });
    expect(() => read(options)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    const identity = loadConfigFiles(options).projectIdentity!;
    trustProjectConfig({ workspaceRoot: options.workspaceRoot, expectedHash: identity.hash, homeDirectory: options.homeDirectory });
    expect(() => read(options)).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
  });

  it("reads a provider registry from the user config and hides base URLs", async () => {
    const options = fixture();
    writeConfig(options.homeDirectory, {
      model: { provider: "gateway", id: "m1" },
      providers: {
        gateway: {
          kind: "openai-chat",
          baseUrl: "https://tenant-42.gateway.invalid/v1",
          credential: { env: "GATEWAY_KEY" },
          models: [{ id: "m1", contextWindowTokens: 32_768 }],
        },
      },
    }, true);

    const configuration = read(options);
    expect(configuration.config.model).toEqual({ provider: "gateway", id: "m1" });
    expect(configuration.config.modelName).toBe("m1");
    expect(configuration.origins.provider).toEqual({ layer: "user" });
    expect(configuration.origins.modelName).toEqual({ layer: "user" });

    let stdout = "";
    const io = { stdout: { write(text: string) { stdout += text; return true; } }, stderr: { write() { return true; } } };
    expect(await runConfigCommand(["read"], io, options.workspaceRoot, options)).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      model: { provider: "gateway", id: "m1" },
      providers: [{ name: "gateway", kind: "openai-chat", models: ["m1"], credential: { env: "GATEWAY_KEY" } }],
    });
    // Tenant identifiers live in gateway paths, so the URL never reaches stdout.
    expect(stdout).not.toContain("tenant-42");
  });
});
