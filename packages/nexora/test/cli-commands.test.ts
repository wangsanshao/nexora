import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { CliIo } from "../src/cli/run-cli.js";
import { runCli } from "./fixtures/isolated-cli.js";

interface Capture {
  readonly io: CliIo;
  stdout(): string;
  stderr(): string;
}

function createIo(): Capture {
  let out = "";
  let err = "";
  const io: CliIo = {
    stdout: { write(text: string) { out += text; return true; } },
    stderr: { write(text: string) { err += text; return true; } },
  };
  return { io, stdout: () => out, stderr: () => err };
}

function parseSingleLine(output: string): Record<string, unknown> {
  const lines = output.trimEnd().split("\n");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stateRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-commands-"));
  roots.push(root);
  return root;
}

function configFile(root: string, value: unknown): string {
  const directory = path.join(root, ".nexora");
  mkdirSync(directory, { mode: 0o700 });
  const file = path.join(directory, "config.jsonc");
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, ...(value as object) }), { mode: 0o600 });
  return file;
}

describe("doctor/config/auth commands", () => {
  it("exposes file layering and hash-bound explicit trust without applying untrusted project values", async () => {
    const home = stateRoot();
    const workspace = stateRoot();
    configFile(home, { modelParameters: { temperature: 0.2 }, retryPolicy: { maxAttempts: 2 } });
    const projectFile = configFile(workspace, { modelParameters: { temperature: 0.5 } });
    const configuration = { homeDirectory: home, environment: {} };
    const read = createIo();
    expect(await runCli(["config", "--workspace", workspace], read.io, "0.0.0", { configuration })).toBe(0);
    const before = parseSingleLine(read.stdout());
    expect(before).toMatchObject({ trust: "untrusted", modelParameters: { temperature: 0.2 } });
    const hash = (before.project as { hash: string }).hash;
    const trusted = createIo();
    expect(await runCli(["config", "trust", "--workspace", workspace, "--hash", hash], trusted.io, "0.0.0", { configuration })).toBe(0);
    expect(parseSingleLine(trusted.stdout()).trust).toBe("trusted");
    const applied = createIo();
    expect(await runCli(["config", "read", "--workspace", workspace, "--temperature", "0.8"], applied.io, "0.0.0", { configuration })).toBe(0);
    expect(parseSingleLine(applied.stdout())).toMatchObject({ trust: "trusted", modelParameters: { temperature: 0.8 }, origins: { "modelParameters.temperature": { layer: "cli" } } });
    writeFileSync(projectFile, '{"schemaVersion":1,"modelParameters":{"temperature":0.6}}');
    const changed = createIo();
    expect(await runCli(["config", "--workspace", workspace], changed.io, "0.0.0", { configuration })).toBe(0);
    expect(parseSingleLine(changed.stdout()).trust).toBe("untrusted");
    const denied = createIo();
    expect(await runCli(["exec", "--workspace", workspace, "--fake", "hello"], denied.io, "0.0.0", { configuration })).toBe(2);
    expect(denied.stderr()).toContain("project_config_untrusted");
    writeFileSync(projectFile, "{ malformed");
    const revoke = createIo();
    expect(await runCli(["config", "revoke", "--workspace", workspace], revoke.io, "0.0.0", { configuration })).toBe(0);
    expect(parseSingleLine(revoke.stdout()).trust).toBe("revoked");
  });

  it("reads, reports and trusts TOML config files, and rejects a layer that has both formats", async () => {
    const home = stateRoot();
    const workspace = stateRoot();
    mkdirSync(path.join(home, ".nexora"), { mode: 0o700 });
    writeFileSync(path.join(home, ".nexora", "config.toml"), "[modelParameters]\ntemperature = 0.2\n", { mode: 0o600 });
    mkdirSync(path.join(workspace, ".nexora"), { mode: 0o755 });
    const projectFile = path.join(workspace, ".nexora", "config.toml");
    writeFileSync(projectFile, "[retryPolicy]\nmaxAttempts = 2\n", { mode: 0o644 });
    const configuration = { homeDirectory: home, environment: {} };
    const read = createIo();
    expect(await runCli(["config", "--workspace", workspace], read.io, "0.0.0", { configuration })).toBe(0);
    const before = parseSingleLine(read.stdout());
    expect(before).toMatchObject({ trust: "untrusted", configFormats: { user: "toml", project: "toml" }, modelParameters: { temperature: 0.2 } });
    expect((before.project as { configPath: string }).configPath).toMatch(/\.nexora[\\/]config\.toml$/u);
    expect((before.origins as Record<string, unknown>)["retryPolicy.maxAttempts"]).toEqual({ layer: "defaults" });
    const hash = (before.project as { hash: string }).hash;
    const trusted = createIo();
    expect(await runCli(["config", "trust", "--workspace", workspace, "--hash", hash], trusted.io, "0.0.0", { configuration })).toBe(0);
    expect(parseSingleLine(trusted.stdout()).trust).toBe("trusted");
    const applied = createIo();
    expect(await runCli(["config", "--workspace", workspace], applied.io, "0.0.0", { configuration })).toBe(0);
    expect(parseSingleLine(applied.stdout())).toMatchObject({ trust: "trusted", origins: { "retryPolicy.maxAttempts": { layer: "project" } } });
    writeFileSync(projectFile, "[retryPolicy]\nmaxAttempts = 3\n");
    const changed = createIo();
    expect(await runCli(["config", "--workspace", workspace], changed.io, "0.0.0", { configuration })).toBe(0);
    expect(parseSingleLine(changed.stdout()).trust).toBe("untrusted");
    writeFileSync(path.join(workspace, ".nexora", "config.jsonc"), '{"schemaVersion":1}', { mode: 0o644 });
    const conflict = createIo();
    expect(await runCli(["config", "--workspace", workspace], conflict.io, "0.0.0", { configuration })).toBe(2);
    expect(conflict.stdout()).toBe("");
    expect(conflict.stderr()).toContain("CONFIG_INVALID");
  });

  it("reports the selected profile, who chose it, and where each value came from", async () => {
    const home = stateRoot();
    const workspace = stateRoot();
    mkdirSync(path.join(home, ".nexora"), { mode: 0o700 });
    const userFile = path.join(home, ".nexora", "config.toml");
    writeFileSync(userFile, [
      'profile = "fast"', "", "[modelParameters]", "temperature = 0.2", "",
      "[profiles.fast.modelParameters]", "temperature = 0.7", "",
    ].join("\n"), { mode: 0o600 });
    const configuration = { homeDirectory: home, environment: {} };
    const selected = createIo();
    expect(await runCli(["config", "--workspace", workspace], selected.io, "0.0.0", { configuration })).toBe(0);
    const report = parseSingleLine(selected.stdout());
    expect(report).toMatchObject({
      profile: { name: "fast", source: "user", layers: ["user"] },
      modelParameters: { temperature: 0.7 },
      origins: { "modelParameters.temperature": { layer: "user", profile: "fast" } },
    });
    expect(report).not.toHaveProperty("profiles");
    writeFileSync(userFile, "[modelParameters]\ntemperature = 0.2\n\n[profiles.fast.modelParameters]\ntemperature = 0.7\n");
    const none = createIo();
    expect(await runCli(["config", "--workspace", workspace], none.io, "0.0.0", { configuration })).toBe(0);
    const unselected = parseSingleLine(none.stdout());
    expect(unselected).not.toHaveProperty("profile");
    expect(unselected).toMatchObject({ modelParameters: { temperature: 0.2 } });
    // The revision follows the expanded values, so selecting changes it and renaming does not.
    expect(unselected.configRevision).not.toBe(report.configRevision);
    writeFileSync(userFile, 'profile = "missing"\n\n[profiles.fast.modelParameters]\ntemperature = 0.7\n');
    const unknown = createIo();
    expect(await runCli(["config", "--workspace", workspace], unknown.io, "0.0.0", { configuration })).toBe(2);
    expect(unknown.stdout()).toBe("");
    expect(unknown.stderr()).toContain("CONFIG_INVALID");
    expect(unknown.stderr()).not.toContain("missing");
  });

  it("rejects invalid environment configuration even when a CLI override could mask it", async () => {
    const home = stateRoot();
    const workspace = stateRoot();
    const output = createIo();
    expect(await runCli(["config", "--workspace", workspace, "--state-dir", workspace], output.io, "0.0.0", {
      configuration: { homeDirectory: home, environment: { NEXORA_STATE_DIR: "" } },
    })).toBe(2);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("CONFIG_INVALID");
  });

  it("outputs a strict schema and validates incompatible models and secret config without echoing values", async () => {
    const schema = createIo();
    expect(await runCli(["config", "schema"], schema.io, "0.0.0")).toBe(0);
    expect(JSON.parse(schema.stdout())).toMatchObject({ additionalProperties: false, required: ["schemaVersion"] });
    expect(JSON.parse(schema.stdout())).toMatchObject({
      properties: { commands: { additionalProperties: false, properties: { codexPrompts: { type: "boolean" } } } },
    });
    const home = stateRoot();
    const workspace = stateRoot();
    const configuration = { homeDirectory: home, environment: { NEXORA_MODEL: "not-a-scripted-model" } };
    const model = createIo();
    expect(await runCli(["exec", "--workspace", workspace, "hi"], model.io, "0.0.0", { configuration })).toBe(2);
    expect(model.stderr()).toContain("configured_model_not_supported_by_scripted_surface");
    configFile(home, { apiKey: "sk-dummy-secret-must-not-appear" });
    const invalid = createIo();
    expect(await runCli(["config", "--workspace", workspace], invalid.io, "0.0.0", { configuration: { ...configuration, environment: {} } })).toBe(2);
    expect(invalid.stdout()).toBe("");
    expect(invalid.stderr()).not.toContain("sk-dummy-secret");
  });

  it("uses effective CLI model parameters, retry and context values in the persisted sampling snapshot", async () => {
    const home = stateRoot();
    const workspace = stateRoot();
    const state = path.join(workspace, "state");
    configFile(home, { stateDir: state, modelParameters: { temperature: 0.1 } });
    const configuration = { homeDirectory: home, environment: {} };
    const output = createIo();
    expect(await runCli(["exec", "--workspace", workspace, "--fake", "hi", "--temperature", "0.7", "--retry-attempts", "1", "--context-window-tokens", "64000"], output.io, "0.0.0", { configuration, projection: { enabled: false } })).toBe(0);
    const id = parseSingleLine(output.stdout()).threadId as string;
    const { SegmentedThreadJournal } = await import("../src/adapters/persistence/segmented-thread-journal.js");
    const records = SegmentedThreadJournal.readRecords(id as never, state);
    const step = records.find((record) => record.payload.type === "samplingStep.started")!;
    expect(step.payload.type === "samplingStep.started" && step.payload.snapshot.model.parameters).toEqual({ temperature: 0.7 });
    expect(step.payload.type === "samplingStep.started" && step.payload.snapshot.configRevision).toMatch(/^sha256:/);
    expect(readFileSync(path.join(home, ".nexora", "config.jsonc"), "utf8")).toContain('"temperature":0.1');
  }, 30_000);
  it("uses the same effective configuration in app-server config/read and sampling", async () => {
    const { PassThrough } = await import("node:stream");
    const { SegmentedThreadJournal } = await import("../src/adapters/persistence/segmented-thread-journal.js");
    const home = stateRoot();
    const workspace = stateRoot();
    const state = path.join(workspace, "state");
    configFile(home, { stateDir: state, modelParameters: { temperature: 0.25 } });
    const stdin = new PassThrough();
    const output = createIo();
    const running = runCli(["app-server", "--workspace", workspace, "--thread", "configured-app-server"],
      { ...output.io, stdin: stdin as unknown as NodeJS.ReadStream }, "0.0.0", {
        configuration: { homeDirectory: home, environment: {} }, projection: { enabled: false },
      });
    const wait = async (predicate: () => boolean) => {
      const deadline = Date.now() + 5_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error("app-server configuration test did not settle");
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    try {
      for (const request of [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolRevision: 1 } },
        { jsonrpc: "2.0", id: 2, method: "config/read" },
        { jsonrpc: "2.0", id: 3, method: "turn/start", params: { prompt: "hi" } },
      ]) stdin.write(`${JSON.stringify(request)}\n`);
      await wait(() => output.stdout().includes('"turn/completed"'));
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "shutdown" })}\n`);
      stdin.end();
      expect(await running).toBe(0);
      const lines = output.stdout().trim().split("\n").map((line) => JSON.parse(line));
      const report = lines.find((line) => line.id === 2).result;
      expect(Object.keys(report).sort()).toEqual(["configRevision", "modelName", "protocol"]);
      const records = SegmentedThreadJournal.readRecords("configured-app-server" as never, state);
      const step = records.find((record) => record.payload.type === "samplingStep.started")!;
      expect(step.payload.type === "samplingStep.started" && step.payload.snapshot.model.parameters).toEqual({ temperature: 0.25 });
      expect(step.payload.type === "samplingStep.started" && step.payload.snapshot.configRevision).toBe(report.configRevision);
      expect(output.stderr()).toBe("");
    } finally { stdin.end(); await running; }
  }, 30_000);

  it("keeps doctor read-only and reports credential metadata without leaking values", async () => {
    const home = stateRoot();
    const workspace = stateRoot();
    const root = stateRoot();
    const output = createIo();
    const { readdirSync } = await import("node:fs");
    const before = readdirSync(root);
    const secret = "sk-dummy-doctor-value";
    expect(await runCli(["doctor", "--state-dir", root], output.io, "0.0.0", {
      configuration: { homeDirectory: home, environment: { OPENAI_API_KEY: secret } },
    })).toBe(0);
    expect(readdirSync(root)).toEqual(before);
    const report = parseSingleLine(output.stdout());
    expect(report.checks).toContainEqual({ id: "credential", status: "ok", detail: "available" });
    expect(output.stdout()).not.toContain(secret);
    expect(output.stderr()).not.toContain(secret);
  });

  it("distinguishes an unsupported schema version from a malformed configuration", async () => {
    const home = stateRoot();
    mkdirSync(path.join(home, ".nexora"), { mode: 0o700 });
    const file = path.join(home, ".nexora", "config.jsonc");
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, modelName: "future-model" }), { mode: 0o600 });
    const configuration = { homeDirectory: home, environment: {} };

    const unsupported = createIo();
    expect(await runCli(["config", "--workspace", home], unsupported.io, "0.0.0", { configuration })).toBe(2);
    expect(unsupported.stderr()).toContain("CONFIG_SCHEMA_UNSUPPORTED");
    expect(unsupported.stdout()).toBe("");
    expect(readFileSync(file, "utf8")).toContain("\"schemaVersion\":2");

    writeFileSync(file, JSON.stringify({ schemaVersion: 1, modelName: "current-model" }), { mode: 0o600 });
    const current = createIo();
    expect(await runCli(["config", "--workspace", home], current.io, "0.0.0", { configuration })).toBe(0);
    expect(parseSingleLine(current.stdout())).toMatchObject({ schemaVersion: 1, modelName: "current-model" });
    expect(readFileSync(file, "utf8")).toContain("\"schemaVersion\":1");
  });

  it("prints the frozen protocol schema and rejects unknown surfaces", async () => {
    const all = createIo();
    expect(await runCli(["protocol", "schema"], all.io, "0.0.0")).toBe(0);
    const schemas = parseSingleLine(all.stdout()) as Record<string, Record<string, unknown>>;
    expect(schemas["jsonl/v1"]).toMatchObject({ $id: "https://nexora.dev/protocol/jsonl-v1.json" });
    expect((schemas["jsonl/v1"]!["oneOf"] as unknown[])).toHaveLength(7);

    const jsonl = createIo();
    expect(await runCli(["protocol", "schema", "jsonl"], jsonl.io, "0.0.0")).toBe(0);
    expect(parseSingleLine(jsonl.stdout())).toHaveProperty("jsonl/v1");

    const unknown = createIo();
    expect(await runCli(["protocol", "schema", "nope"], unknown.io, "0.0.0")).toBe(2);
    expect(unknown.stderr()).toContain("protocol_schema_unknown");
    expect(unknown.stdout()).toBe("");
  });

  it("reports a missing state directory as a warning without failing", async () => {
    const output = createIo();
    const missing = path.join(stateRoot(), "missing");

    expect(await runCli(["doctor", "--state-dir", missing], output.io, "0.0.0")).toBe(0);
    const report = parseSingleLine(output.stdout());
    expect(report).toMatchObject({ protocol: "nexora.public.draft", version: 0, type: "doctor", ok: true });
    const checks = report["checks"] as Array<{ id: string; status: string; detail: string }>;
    expect(checks.find((check) => check.id === "state-dir")).toMatchObject({ status: "warn" });
    expect(checks.find((check) => check.id === "node")).toMatchObject({ status: "ok" });
    expect(output.stderr()).toBe("");
  }, 30_000);

  it("validates an existing private state directory", async () => {
    const output = createIo();
    const root = stateRoot();

    expect(await runCli(["doctor", "--state-dir", root], output.io, "0.0.0")).toBe(0);
    const report = parseSingleLine(output.stdout());
    const checks = report["checks"] as Array<{ id: string; status: string; detail: string }>;
    expect(report["ok"]).toBe(true);
    expect(checks.find((check) => check.id === "state-dir")?.status).toBe("ok");
    expect(checks.find((check) => check.id === "storage")?.status).toBe("warn");
  }, 30_000);

  it("prints the effective configuration with its source", async () => {
    const output = createIo();
    const root = stateRoot();

    expect(await runCli(["config", "--state-dir", root], output.io, "0.0.0")).toBe(0);
    expect(parseSingleLine(output.stdout())).toMatchObject({
      type: "config",
      source: "layered",
      stateDir: root,
      configRevision: expect.stringMatching(/^sha256:/),
      origins: { stateDir: { layer: "cli" } },
      configFileLayering: "available",
      modelName: "scripted-chat",
    });
  });

  it("reports credential presence without printing the value", async () => {
    const original = process.env["OPENAI_API_KEY"];
    const secret = "sk-test-should-never-appear";
    try {
      process.env["OPENAI_API_KEY"] = secret;
      const configured = createIo();
      expect(await runCli(["auth", "status"], configured.io, "0.0.0")).toBe(0);
      const report = parseSingleLine(configured.stdout());
      expect(report).toMatchObject({ type: "auth", provider: "openai", credential: "env", keychain: "unavailable" });
      expect(configured.stdout()).not.toContain(secret);
      expect(configured.stderr()).not.toContain(secret);

      delete process.env["OPENAI_API_KEY"];
      const missing = createIo();
      expect(await runCli(["auth"], missing.io, "0.0.0")).toBe(0);
      expect(parseSingleLine(missing.stdout())).toMatchObject({ credential: "missing" });
    } finally {
      if (original === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = original;
    }
  });

  it("rejects unknown options with a usage exit code", async () => {
    for (const argv of [["doctor", "--nope"], ["config", "--nope"], ["auth", "nope"], ["auth", "status", "--nope"]]) {
      const output = createIo();
      expect(await runCli(argv, output.io, "0.0.0")).toBe(2);
      expect(output.stderr()).not.toBe("");
      expect(output.stdout()).toBe("");
    }
  });
});
