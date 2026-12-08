import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createDefaultConfig, resolveConfig } from "../../src/application/config/resolver.js";
import { ConfigError } from "../../src/application/config/schema.js";
import { prepareCommand, findCommand } from "../../src/cli/command-table.js";
import { configOverridesToDocument, buildConfigOverridePatch } from "../../src/cli/config-overrides.js";
import { configFailureMessage, parseConfigurationArgs, readCliConfiguration } from "../../src/cli/configuration.js";
import { HELP_TEXT } from "../../src/cli/help.js";
import type { CliIo } from "../../src/cli/types.js";
import { runCli } from "../fixtures/isolated-cli.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-overrides-"));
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

function capture(): { io: CliIo; stderr(): string } {
  let err = "";
  return { io: { stdout: { write: () => undefined }, stderr: { write: (text: string) => { err += text; } } }, stderr: () => err };
}

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return configFailureMessage(error);
  }
  throw new Error("expected a failure");
}

describe("-c key=value parsing", () => {
  it("expands dotted paths into a nested document", () => {
    expect(configOverridesToDocument(["model_context_window=1000", "mcp_servers.alpha.command=node", "mcp_servers.alpha.args=[\"a\", \"b\"]"]))
      .toEqual({ model_context_window: 1000, mcp_servers: { alpha: { command: "node", args: ["a", "b"] } } });
    expect(configOverridesToDocument([" retryPolicy.maxAttempts = 3 "])).toEqual({ retryPolicy: { maxAttempts: 3 } });
  });

  it("parses the value as TOML and falls back to the string, like Codex", () => {
    expect(configOverridesToDocument(["a=true", "b=12", "c=0.5", "d=\"quoted\"", "e='lit'", "f=[1, 2]", "g={ x = 1 }"]))
      .toEqual({ a: true, b: 12, c: 0.5, d: "quoted", e: "lit", f: [1, 2], g: { x: 1 } });
    // Not valid TOML: the text itself, with surrounding quotes trimmed.
    expect(configOverridesToDocument(["m=gpt-5", "n=model with spaces", "o=\"unterminated", "p="]))
      .toEqual({ m: "gpt-5", n: "model with spaces", o: "unterminated", p: "" });
  });

  it("keeps the last value of a repeated key and lets a deeper key replace a scalar", () => {
    expect(configOverridesToDocument(["a.b=1", "a.b=2"])).toEqual({ a: { b: 2 } });
    expect(configOverridesToDocument(["a=1", "a.b=2"])).toEqual({ a: { b: 2 } });
    expect(configOverridesToDocument(["a.b=2", "a=1"])).toEqual({ a: 1 });
    expect(configOverridesToDocument(["a.b=1", "a.c=2"])).toEqual({ a: { b: 1, c: 2 } });
  });

  it.each(["", "=1", "novalue", ".a=1", "a.=1", "a..b=1", "a b=1", "a.__proto__.x=1", "constructor=1", "prototype.x=1",
    "a.b.c.d.e.f.g.h.i=1", "\"quoted\"=1"])("rejects the malformed key in %j without echoing it", (override) => {
    expect(failure(() => configOverridesToDocument([override]))).toBe("CONFIG_INVALID");
  });

  it("refuses invocation consent keys, which have dedicated flags", () => {
    for (const key of ["allowModelNetwork", "allowMcpNetwork", "network_access"]) {
      expect(failure(() => configOverridesToDocument([`${key}=true`]))).toBe("CONFIG_POLICY_VIOLATION");
      expect(failure(() => configOverridesToDocument([`${key}.x=true`]))).toBe("CONFIG_POLICY_VIOLATION");
    }
  });
});

describe("-c validation uses the configuration schema", () => {
  it("folds Codex aliases exactly like the file does", () => {
    const patch = buildConfigOverridePatch(["model_context_window=64000", "model=fixture-model", "sandbox_mode=read-only"]);
    expect(patch).toMatchObject({ contextBudget: { contextWindowTokens: 64_000 }, modelName: "fixture-model", sandbox_mode: "read-only" });
  });

  it("rejects unknown keys, bad values and out-of-range values with the file's errors", () => {
    expect(failure(() => buildConfigOverridePatch(["nope=1"]))).toBe("CONFIG_INVALID");
    expect(failure(() => buildConfigOverridePatch(["schemaVersion=4"]))).toBe("CONFIG_INVALID");
    expect(failure(() => buildConfigOverridePatch(["model_context_window=abc"]))).toBe("CONFIG_INVALID");
    expect(failure(() => buildConfigOverridePatch(["model_context_window=0"]))).toBe("CONFIG_INVALID");
    expect(failure(() => buildConfigOverridePatch(["modelParameters.temperature=3"]))).toBe("CONFIG_INVALID");
    expect(failure(() => buildConfigOverridePatch(["sandbox_mode=none"]))).toBe("CONFIG_INVALID");
    expect(failure(() => buildConfigOverridePatch(["tui.status_line=[\"bogus\"]"]))).toBe("CONFIG_INVALID");
  });

  it("reports recognised Codex keys nexora lacks as CONFIG_UNSUPPORTED_KEY, never echoing the value", () => {
    expect(failure(() => buildConfigOverridePatch(["tui.theme=dark"]))).toBe("CONFIG_UNSUPPORTED_KEY key=tui.theme");
    expect(failure(() => buildConfigOverridePatch(["approval_policy=never"]))).toBe("CONFIG_UNSUPPORTED_KEY key=approval_policy");
    expect(failure(() => buildConfigOverridePatch(["history=secret-value"]))).toBe("CONFIG_UNSUPPORTED_KEY key=history");
    expect(failure(() => buildConfigOverridePatch(["mcp_servers.alpha.oauth.client_id=x"]))).toBe("CONFIG_UNSUPPORTED_KEY key=mcp_servers.<id>.oauth");
  });

  it("passes -c profile=... through as a profile selection and keeps profile tables out of the CLI layer", () => {
    for (const override of ["profile=fast", "profile=\"fast\""]) {
      expect(buildConfigOverridePatch([override]).profile).toBe("fast");
    }
    // A profile table is a document-level definition: the CLI layer may select one, not define one.
    const defined = buildConfigOverridePatch(["profiles.fast.modelName=x"]);
    expect(() => resolveConfig({ defaults: createDefaultConfig({ stateDir: "/tmp/nexora-test-state" }), cli: defined })).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
  });

  it("selects a profile with --profile, rejects duplicates and disagreeing -c profile=", () => {
    expect(parseConfigurationArgs(["--profile", "fast"]).patch.profile).toBe("fast");
    expect(parseConfigurationArgs(["--profile", "fast", "-c", "profile=fast"]).patch.profile).toBe("fast");
    expect(failure(() => parseConfigurationArgs(["--profile", "fast", "-c", "profile=slow"]))).toBe("cli_override_conflict");
    expect(failure(() => parseConfigurationArgs(["--profile", "a", "--profile", "b"]))).toMatch(/^CONFIG_/u);
    expect(failure(() => parseConfigurationArgs(["--profile"]))).toMatch(/^CONFIG_/u);
  });
});

describe("-c reaches the resolver as the CLI layer", () => {
  it("overrides every lower layer including the environment, with per-leaf origins", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { modelName: "user-model", contextBudget: { contextWindowTokens: 50_000 } }, true);
    options.environment = { NEXORA_MODEL: "env-model" };
    const configuration = read(options, ["-c", "model_context_window=64000", "-c", "retryPolicy.maxAttempts=2", "--config", "modelParameters.temperature=0.25"]);
    expect(configuration.config.contextBudget.contextWindowTokens).toBe(64_000);
    expect(configuration.config.retryPolicy.maxAttempts).toBe(2);
    expect(configuration.config.modelParameters.temperature).toBe(0.25);
    expect(configuration.config.modelName).toBe("env-model");
    expect(configuration.origins["contextBudget.contextWindowTokens"]).toEqual({ layer: "cli" });
    expect(configuration.origins["retryPolicy.maxAttempts"]).toEqual({ layer: "cli" });
    expect(configuration.origins["modelParameters.temperature"]).toEqual({ layer: "cli" });
    expect(configuration.origins.modelName).toEqual({ layer: "environment" });
    const overridden = read(options, ["-c", "model=cli-model"]);
    expect(overridden.config.modelName).toBe("cli-model");
    expect(overridden.origins.modelName).toEqual({ layer: "cli" });
  });

  it("removes -c and its value from the arguments the command receives", () => {
    const parsed = parseConfigurationArgs(["-c", "model_context_window=1000", "hello", "--config", "model=x", "--workspace", "/w"]);
    expect(parsed.args).toEqual(["hello", "--workspace", "/w"]);
  });

  it("uses the last of a repeated key", () => {
    const options = fixture();
    expect(read(options, ["-c", "model_context_window=20000", "-c", "model_context_window=30000"]).config.contextBudget.contextWindowTokens).toBe(30_000);
  });

  it("is the same configuration as the equivalent dedicated flag, at the same layer", () => {
    const options = fixture();
    const viaFlag = read(options, ["--context-window-tokens", "20000", "--temperature", "0.5"]);
    const viaOverride = read(options, ["-c", "contextBudget.contextWindowTokens=20000", "-c", "modelParameters.temperature=0.5"]);
    expect(viaOverride.revision).toBe(viaFlag.revision);
    expect(viaOverride.origins).toEqual(viaFlag.origins);
  });

  it("enters mcp_servers through the same table as the file", () => {
    const options = fixture();
    const configuration = read(options, ["-c", "mcp_servers.alpha.command=node", "-c", "mcp_servers.alpha.args=[\"server.js\"]", "-c", "mcp_servers.alpha.tool_timeout_sec=20"]);
    expect(configuration.config.mcp).toMatchObject({ servers: [{ name: "alpha", kind: "stdio", command: "node", args: ["server.js"], timeoutMs: 20_000 }] });
    expect(configuration.origins["mcp.servers"]).toEqual({ layer: "cli" });
  });

  it("may set user-layer fields (provider, model selection) because -c is an explicit CLI invocation", () => {
    const options = fixture();
    const configuration = read(options, ["-c", "provider=openai", "-c", "model=fixture-model"]);
    expect(configuration.config).toMatchObject({ provider: "openai", modelName: "fixture-model" });
    expect(configuration.origins.provider).toEqual({ layer: "cli" });
    const nested = read(options, ["-c", "model.provider=deepseek", "-c", "model.id=chat"]);
    expect(nested.config.model).toEqual({ provider: "deepseek", id: "chat" });
  });

  it("does not let -c carry consent; the dedicated flags remain the only way", () => {
    const options = fixture();
    expect(() => read(options, ["-c", "allowModelNetwork=true"])).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    expect(() => read(options, ["-c", "allowMcpNetwork=true"])).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    expect(() => read(options, ["-c", "network_access=true"])).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    const configuration = read(options, ["-c", "model=x", "--allow-model-network"]);
    expect(configuration.allowModelNetwork).toBe(true);
    expect(read(options, ["-c", "model=x"]).allowModelNetwork).toBe(false);
  });

  it("cannot launder project-layer violations: the project file is still checked", () => {
    const options = fixture();
    writeConfig(options.workspaceRoot, { provider: "openai" });
    expect(() => read(options, ["-c", "provider=scripted"])).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
    writeConfig(options.workspaceRoot, { permissionProfile: "dangerous-host-access" });
    expect(() => read(options, ["-c", "sandbox_mode=read-only"])).toThrow(expect.objectContaining({ code: "CONFIG_POLICY_VIOLATION" }));
  });

  it("applies cross-field limits to the combined CLI layer", () => {
    const options = fixture();
    expect(() => read(options, ["-c", "contextBudget.reserveOutputTokens=5000", "--context-window-tokens", "4000"])).toThrow(ConfigError);
    expect(() => read(options, ["-c", "retryPolicy.baseDelayMs=500", "-c", "retryPolicy.maxDelayMs=100"])).toThrow(ConfigError);
  });

  it("rejects a missing, empty or NUL-carrying value", () => {
    expect(() => parseConfigurationArgs(["-c"])).toThrow(ConfigError);
    expect(() => parseConfigurationArgs(["--config"])).toThrow(ConfigError);
    expect(() => parseConfigurationArgs(["-c", ""])).toThrow(ConfigError);
    expect(() => parseConfigurationArgs(["-c", "model=a\0b"])).toThrow(ConfigError);
  });
});

describe("--sandbox and --ask-for-approval", () => {
  it("are the sandbox_mode and approval_policy aliases at the CLI layer", () => {
    const options = fixture();
    for (const [flag, profile] of [["read-only", "untrusted"], ["workspace-write", "workspace-write"], ["danger-full-access", "dangerous-host-access"]] as const) {
      const configuration = read(options, ["--sandbox", flag]);
      expect(configuration.config.permissionProfile).toBe(profile);
      expect(configuration.origins.permissionProfile).toEqual({ layer: "cli" });
    }
    for (const [flag, mode] of [["untrusted", "always"], ["on-request", "always"], ["on-failure", "on-risk"]] as const) {
      const configuration = read(options, ["--ask-for-approval", flag]);
      expect(configuration.config.approvalMode).toBe(mode);
      expect(configuration.origins.approvalMode).toEqual({ layer: "cli" });
    }
    const viaConfig = read(options, ["-c", "sandbox_mode=workspace-write", "-c", "approval_policy=on-request"]);
    const viaFlags = read(options, ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"]);
    expect(viaFlags.revision).toBe(viaConfig.revision);
    expect(viaFlags.args).toEqual(viaConfig.args);
  });

  it("override the user layer", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { sandbox_mode: "workspace-write", approval_policy: "on-request" }, true);
    const configuration = read(options, ["--sandbox", "read-only", "--ask-for-approval", "on-failure"]);
    expect(configuration.config).toMatchObject({ permissionProfile: "untrusted", approvalMode: "on-risk" });
    expect(configuration.origins.permissionProfile).toEqual({ layer: "cli" });
  });

  it("report unsupported and invalid values like the configuration file does", () => {
    const options = fixture();
    expect(failure(() => read(options, ["--ask-for-approval", "never"]))).toBe("CONFIG_UNSUPPORTED_KEY key=approval_policy");
    expect(failure(() => read(options, ["--ask-for-approval", "always"]))).toBe("CONFIG_INVALID");
    expect(failure(() => read(options, ["--sandbox", "none"]))).toBe("CONFIG_INVALID");
    expect(failure(() => read(options, ["--sandbox", "DANGER-FULL-ACCESS"]))).toBe("CONFIG_INVALID");
    expect(failure(() => read(options, ["--sandbox", "read-only", "--sandbox", "workspace-write"]))).toBe("CONFIG_INVALID");
    expect(failure(() => read(options, ["--ask-for-approval", "on-request", "--ask-for-approval", "on-request"]))).toBe("CONFIG_INVALID");
    expect(failure(() => read(options, ["--sandbox"]))).toBe("CONFIG_INVALID");
    expect(failure(() => read(options, ["--sandbox", "read\0only"]))).toBe("CONFIG_INVALID");
  });

  it("conflict with -c on the same setting, but agree when equal", () => {
    const options = fixture();
    expect(failure(() => read(options, ["--sandbox", "read-only", "-c", "sandbox_mode=workspace-write"]))).toBe("cli_override_conflict");
    expect(failure(() => read(options, ["--sandbox", "read-only", "-c", "permissionProfile=workspace-write"]))).toBe("cli_override_conflict");
    expect(failure(() => read(options, ["--ask-for-approval", "on-failure", "-c", "approvalMode=always"]))).toBe("cli_override_conflict");
    expect(failure(() => read(options, ["--model", "a", "-c", "model=b"]))).toBe("cli_override_conflict");
    expect(failure(() => read(options, ["--temperature", "0.5", "-c", "modelParameters.temperature=0.6"]))).toBe("cli_override_conflict");
    expect(failure(() => read(options, ["--model", "a", "-c", "model.provider=x", "-c", "model.id=b"]))).toBe("cli_override_conflict");
    expect(failure(() => read(options, ["--provider", "openai", "-c", "model_provider=deepseek"]))).toBe("cli_override_conflict");
    expect(read(options, ["--sandbox", "read-only", "-c", "sandbox_mode=read-only"]).config.permissionProfile).toBe("untrusted");
    expect(read(options, ["--model", "a", "-c", "model=a"]).config.modelName).toBe("a");
    // different leaves of the same table do not conflict
    expect(read(options, ["--temperature", "0.5", "-c", "modelParameters.max_output_tokens=100"]).config.modelParameters)
      .toEqual({ temperature: 0.5, max_output_tokens: 100 });
  });
});

describe("--allow-apply-patch with an explicit sandbox", () => {
  it("still implies workspace-write when nothing else chose a profile", () => {
    const options = fixture();
    const configuration = read(options, ["--allow-apply-patch"]);
    expect(configuration.config.permissionProfile).toBe("workspace-write");
    expect(configuration.origins.permissionProfile).toEqual({ layer: "cli" });
    expect(configuration.args).toContain("--allow-apply-patch");
  });

  it("accepts an explicit workspace-write", () => {
    const options = fixture();
    for (const args of [["--sandbox", "workspace-write"], ["-c", "sandbox_mode=workspace-write"], ["-c", "permissionProfile=workspace-write"]]) {
      expect(read(options, ["--allow-apply-patch", ...args]).config.permissionProfile).toBe("workspace-write");
    }
  });

  it("fails on a different explicit sandbox instead of picking one", () => {
    const options = fixture();
    for (const args of [
      ["--sandbox", "read-only"], ["--sandbox", "danger-full-access"],
      ["-c", "sandbox_mode=read-only"], ["-c", "permissionProfile=untrusted"], ["-c", "permissionProfile=dangerous-host-access"],
    ]) {
      expect(failure(() => read(options, ["--allow-apply-patch", ...args])), args.join(" ")).toBe("allow_apply_patch_sandbox_conflict");
      expect(failure(() => read(options, [...args, "--allow-apply-patch"])), args.join(" ")).toBe("allow_apply_patch_sandbox_conflict");
    }
  });

  it("does not treat a user-layer sandbox as an explicit CLI choice (existing behavior)", () => {
    const options = fixture();
    writeConfig(options.homeDirectory, { sandbox_mode: "read-only" }, true);
    expect(read(options, ["--allow-apply-patch"]).config.permissionProfile).toBe("workspace-write");
  });
});

describe("which commands take the override flags", () => {
  const flags: readonly (readonly string[])[] = [["-c", "model_context_window=64000"], ["--config", "model_context_window=64000"], ["--sandbox", "read-only"], ["--ask-for-approval", "on-request"]];

  it("consumes them for exec, tui and app-server", () => {
    for (const name of ["exec", "tui", "app-server"]) {
      for (const flag of flags) {
        const output = capture();
        const workspace = fixture();
        const prepared = prepareCommand(findCommand(name)!, [...flag, "--workspace", workspace.workspaceRoot], output.io, { configuration: { homeDirectory: workspace.homeDirectory, environment: {} } });
        expect(prepared.ok, `${name} ${flag[0]}`).toBe(true);
        if (prepared.ok) expect(prepared.args).toEqual(["--workspace", workspace.workspaceRoot]);
        expect(output.stderr()).toBe("");
      }
    }
  });

  it("rejects them with a usage error and exit code 2 for stateful and none commands", () => {
    for (const name of ["thread", "gc", "doctor", "config", "protocol", "auth"]) {
      for (const flag of flags) {
        const output = capture();
        const options = { configuration: { homeDirectory: fixture().homeDirectory, environment: {} } };
        expect(prepareCommand(findCommand(name)!, ["list", ...flag], output.io, options), `${name} ${flag[0]}`).toEqual({ ok: false, exitCode: 2 });
        expect(output.stderr()).toBe(`${flag[0]} is not supported by 'nexora ${name}'; it applies to exec, tui, app-server\n`);
      }
    }
  });

  it("keeps --config as the MCP document flag of `mcp` but rejects the other overrides there", () => {
    const output = capture();
    const options = { configuration: { homeDirectory: fixture().homeDirectory, environment: {} } };
    const mcp = findCommand("mcp")!;
    expect(prepareCommand(mcp, ["status", "--config", "/x.json"], output.io, options).ok).toBe(true);
    expect(prepareCommand(mcp, ["status", "-c", "a=b"], output.io, options)).toEqual({ ok: false, exitCode: 2 });
    expect(prepareCommand(mcp, ["status", "--sandbox", "read-only"], output.io, options)).toEqual({ ok: false, exitCode: 2 });
  });

  it("exits 2 through runCli for a stateful command and for a bad override on a surface", async () => {
    for (const args of [["thread", "list", "-c", "a=b"], ["gc", "--sandbox", "read-only"], ["doctor", "--profile", "x"]]) {
      const output = capture();
      expect(await runCli(args, output.io, "0.0.0")).toBe(2);
      expect(output.stderr()).toContain("is not supported by 'nexora ");
    }
    for (const args of [["exec", "--fake", "hi", "-c", "bogus=1"], ["exec", "--fake", "hi", "--ask-for-approval", "never"], ["tui", "-c", "profile=x"]]) {
      const output = capture();
      expect(await runCli(args, output.io, "0.0.0")).toBe(2);
    }
  });
});

describe("argument gate and duplicate rules apply to the new flags", () => {
  it("rejects a repeated --sandbox or --ask-for-approval, but allows repeated -c", () => {
    expect(() => parseConfigurationArgs(["--sandbox", "read-only", "--sandbox", "read-only"])).toThrow(ConfigError);
    expect(() => parseConfigurationArgs(["--ask-for-approval", "on-request", "--ask-for-approval", "on-request"])).toThrow(ConfigError);
    expect(() => parseConfigurationArgs(["-c", "model=a", "-c", "model=a", "--config", "model=a"])).not.toThrow();
  });

  it("counts -c arguments toward the 256 argument and 64 KiB limits", async () => {
    const many = Array.from({ length: 130 }, () => ["-c", "model=a"]).flat();
    const output = capture();
    expect(await runCli(["exec", "--fake", "hi", ...many], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toBe("CLI arguments exceed the configured limit\n");
    const large = capture();
    expect(await runCli(["exec", "--fake", "hi", "-c", `model="${"x".repeat(70_000)}"`], large.io, "0.0.0")).toBe(2);
    expect(large.stderr()).toBe("CLI arguments exceed the configured limit\n");
  });
});

describe("help", () => {
  it("documents -c/--config, --sandbox and --ask-for-approval and where they apply", () => {
    expect(HELP_TEXT).toContain("-c, --config <key=value>");
    expect(HELP_TEXT).toContain("--sandbox <read-only|workspace-write|danger-full-access>");
    expect(HELP_TEXT).toContain("--ask-for-approval <untrusted|on-request|on-failure>");
    expect(HELP_TEXT).toContain("  nexora exec [-c <key=value>] [--sandbox <mode>] [--ask-for-approval <policy>] [--profile <name>] [--dangerously-bypass-approvals] ...");
    expect(HELP_TEXT).toContain("  nexora tui [-c <key=value>]");
    expect(HELP_TEXT).toContain("  nexora app-server [-c <key=value>]");
    expect(HELP_TEXT).toContain("--allow-apply-patch implies workspace-write and conflicts with a");
    expect(HELP_TEXT).toContain("mcp status --config <path>");
  });

  it("documents the bypass flag as dangerous, never persisted, and distinct from apply_patch", () => {
    expect(HELP_TEXT).toContain("--dangerously-bypass-approvals  DANGEROUS: auto-approve every tool call");
    expect(HELP_TEXT).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(HELP_TEXT).toContain("no sandbox isolation");
    expect(HELP_TEXT).toContain("irreversible side effects");
    expect(HELP_TEXT).toContain("never persisted and never settable by a project");
    expect(HELP_TEXT).toContain("does not register apply_patch");
  });
});
