import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli, type CliRunOptions } from "../../src/cli/run-cli.js";
import { deriveMcpOAuthKey } from "../../src/adapters/mcp/oauth/oauth-store.js";
import { OutputSink } from "../app-server/harness.js";

const roots: string[] = [];
const posixIt = it.runIf(process.platform !== "win32");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(mode = 0o700): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-doctor-"));
  chmodSync(directory, mode);
  roots.push(directory);
  return directory;
}

interface Env {
  readonly home: string;
  readonly state: string;
  readonly workspace: string;
  readonly options: CliRunOptions;
  readonly stdout: OutputSink;
  readonly stderr: OutputSink;
}

function fixture(): Env {
  const home = root();
  const state = root();
  const workspace = root();
  return {
    home,
    state,
    workspace,
    options: { configuration: { homeDirectory: home, environment: {} }, projection: { enabled: false } },
    stdout: new OutputSink(),
    stderr: new OutputSink(),
  };
}

async function doctor(env: Env, args: readonly string[] = []) {
  const io = { stdout: env.stdout, stderr: env.stderr };
  const code = await runCli(["doctor", "--state-dir", env.state, ...args], io, "9.9.9", env.options);
  const lines = env.stdout.lines;
  const parsed = lines.length > 0 && lines[0]!.startsWith("{") ? JSON.parse(lines[0]!) as Record<string, unknown> : null;
  return { code, parsed };
}

function checks(report: Record<string, unknown> | null): Array<{ id: string; status: string; detail: string }> {
  return (report?.["checks"] as Array<{ id: string; status: string; detail: string }>) ?? [];
}

function check(report: Record<string, unknown> | null, id: string) {
  return checks(report).find((entry) => entry.id === id);
}

function thread(state: string, id: string, options: { readonly tail?: string; readonly legacy?: boolean } = {}): string {
  const directory = path.join(state, "threads", id);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (options.legacy === true) {
    writeFileSync(path.join(directory, "journal.jsonl"), `${JSON.stringify({ recordId: "r1" })}\n`);
    return directory;
  }
  mkdirSync(path.join(directory, "journal-segments"), { mode: 0o700 });
  const segment = path.join(directory, "journal-segments", "segment-000001.jsonl");
  writeFileSync(segment, `${JSON.stringify({ recordId: "r1" })}\n`);
  if (options.tail !== undefined) writeFileSync(segment, options.tail, { flag: "a" });
  writeFileSync(path.join(directory, "journal.manifest.json"), JSON.stringify({
    kind: "nexora.threadJournal.manifest",
    layout: "jsonl-segments",
    schemaVersion: 1,
    threadId: id,
    highestDurableRecordSequence: 1,
    segments: [{
      closed: false,
      firstRecordSequence: 1,
      lastRecordSequence: null,
      relativePath: "journal-segments/segment-000001.jsonl",
      schemaVersion: 1,
      segmentId: "segment-000001",
    }],
  }));
  return directory;
}

describe("doctor diagnostics", () => {
  it("reports installation, config, storage and tooling checks", async () => {
    const env = fixture();
    const { code, parsed } = await doctor(env);

    expect(code).toBe(0);
    expect(parsed).toMatchObject({ protocol: "nexora.public.draft", type: "doctor", ok: true });
    const ids = checks(parsed).map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining([
      "node", "platform", "state-dir", "storage", "journal", "thread-lock", "projection", "disk",
      "config", "credential", "credential-source", "keychain", "logs", "search", "git", "sandbox", "tui-runtime",
    ]));
    expect(check(parsed, "state-dir")).toMatchObject({ status: "ok", detail: "private" });
    expect(check(parsed, "config")?.detail).toContain("provider=scripted");
    expect(check(parsed, "config")?.detail).toContain("trust=absent");
    expect(check(parsed, "logs")?.detail).toBe("off");
    expect(check(parsed, "sandbox")?.status).toBe("warn");
    expect(check(parsed, "sandbox")?.detail).toContain("--accept-process-crash-durability");
    expect(check(parsed, "sandbox")?.detail).toContain("durability tier detected for the state directory");
    expect(env.stderr.lines).toEqual([]);
  }, 20_000);

  it("renders a human report on request", async () => {
    const env = fixture();
    const { code } = await doctor(env, ["--human"]);
    expect(code).toBe(0);
    const text = env.stdout.lines.join("");
    expect(text.startsWith("nexora doctor: ok")).toBe(true);
    expect(text).toContain("ok   node");
    expect(text).not.toContain("\"protocol\"");
  }, 20_000);

  it("reports an untrusted project config as a warning and never applies it", async () => {
    const env = fixture();
    mkdirSync(path.join(env.workspace, ".nexora"), { mode: 0o700 });
    writeFileSync(path.join(env.workspace, ".nexora", "config.jsonc"), '{ "schemaVersion": 1, "modelName": "project-model" }\n');

    const { code, parsed } = await doctor(env, ["--workspace", env.workspace]);

    expect(code).toBe(0);
    expect(check(parsed, "config")).toMatchObject({ status: "warn" });
    expect(check(parsed, "config")?.detail).toContain("trust=untrusted");
    expect(check(parsed, "config")?.detail).toContain("provider=scripted");
  }, 20_000);

  it("fails on an unparsable project config instead of exiting during resolution", async () => {
    const env = fixture();
    mkdirSync(path.join(env.workspace, ".nexora"), { mode: 0o700 });
    writeFileSync(path.join(env.workspace, ".nexora", "config.jsonc"), "{ not jsonc\n");

    const { code, parsed } = await doctor(env, ["--workspace", env.workspace]);

    expect(code).toBe(1);
    expect(parsed?.["ok"]).toBe(false);
    expect(check(parsed, "config")).toMatchObject({ status: "fail" });
  }, 20_000);

  it("validates journal manifests, tails and legacy layouts", async () => {
    const healthy = fixture();
    thread(healthy.state, "thread-healthy");
    const healthyResult = await doctor(healthy);
    expect(healthyResult.code).toBe(0);
    expect(check(healthyResult.parsed, "journal")).toMatchObject({ status: "ok", detail: "1 healthy, 0 legacy, 0 invalid" });

    const corrupted = fixture();
    thread(corrupted.state, "thread-corrupt", { tail: "{ broken\n" });
    const corruptResult = await doctor(corrupted);
    expect(corruptResult.code).toBe(1);
    expect(check(corruptResult.parsed, "journal")).toMatchObject({ status: "fail", detail: "0 healthy, 0 legacy, 1 invalid" });

    const legacy = fixture();
    thread(legacy.state, "thread-legacy", { legacy: true });
    const legacyResult = await doctor(legacy);
    expect(legacyResult.code).toBe(0);
    expect(check(legacyResult.parsed, "journal")).toMatchObject({ status: "warn", detail: "0 healthy, 1 legacy, 0 invalid" });
  }, 20_000);

  it.runIf(process.platform === "darwin")("reports the macOS keychain only when explicitly enabled", async () => {
    const base = fixture();
    const disabled = await doctor(base);
    expect(check(disabled.parsed, "keychain")).toMatchObject({ status: "warn", detail: "unavailable" });
    expect(check(disabled.parsed, "credential-source")).toMatchObject({ detail: "none" });

    const enabled = {
      ...base,
      stdout: new OutputSink(),
      stderr: new OutputSink(),
      options: {
        ...base.options,
        configuration: { homeDirectory: base.home, environment: { NEXORA_KEYCHAIN: "1" } },
      },
    };
    const result = await doctor(enabled);
    expect(result.code).toBe(0);
    expect(check(result.parsed, "keychain")).toMatchObject({ detail: "macos-security" });
    expect(check(result.parsed, "credential-source")).toMatchObject({ detail: "keychain" });
    expect(check(result.parsed, "credential")).toMatchObject({ status: "ok", detail: "available" });
  });

  it("warns about a held Thread lock without taking it", async () => {
    const env = fixture();
    const directory = thread(env.state, "thread-locked");
    mkdirSync(path.join(directory, ".nexora-lock"), { mode: 0o700 });

    const { code, parsed } = await doctor(env);

    expect(code).toBe(0);
    expect(check(parsed, "thread-lock")).toMatchObject({ status: "warn", detail: "1 held (owner unknown)" });
    expect(existsSync(path.join(directory, ".nexora-lock"))).toBe(true);
  }, 20_000);

  posixIt("writes a redacted doctor bundle outside the state directory", async () => {
    const env = fixture();
    const logs = path.join(env.home, ".nexora", "logs");
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    chmodSync(logs, 0o700);
    writeFileSync(path.join(logs, "20260101T000000000Z-inv-1.log"), [
      JSON.stringify({ time: "2026-01-01T00:00:00.000Z", level: "warn", event: "turn.completed", invocationId: "inv-1", threadId: "thread-1", turnId: "turn-1", status: "failed", code: "model_http" }),
      JSON.stringify({ time: "2026-01-01T00:00:01.000Z", level: "debug", event: "invocation.started", invocationId: "inv-1", mode: "exec" }),
      "",
    ].join("\n"));
    const output = path.join(root(), "bundle.json");

    const { code, parsed } = await doctor(env, ["--bundle", output]);

    expect(code).toBe(0);
    expect(check(parsed, "bundle")).toMatchObject({ status: "ok" });
    const bundle = JSON.parse(readFileSync(output, "utf8")) as Record<string, unknown>;
    expect(bundle).toMatchObject({ protocol: "nexora.doctor.bundle", schemaVersion: 1, version: "9.9.9" });
    expect(Array.isArray(bundle["checks"])).toBe(true);
    const entries = bundle["logs"] as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ event: "turn.completed", level: "warn", invocationId: "inv-1", code: "model_http" });
    expect(entries[0]).not.toHaveProperty("threadId");
    expect(entries[0]).not.toHaveProperty("turnId");
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(readFileSync(output, "utf8")).not.toContain("thread-1");
  }, 20_000);

  it("fails the bundle check without failing the state checks", async () => {
    const env = fixture();
    const { code, parsed } = await doctor(env, ["--bundle", path.join(env.state, "missing", "bundle.json")]);

    expect(code).toBe(1);
    expect(check(parsed, "bundle")).toMatchObject({ status: "fail", detail: "doctor_bundle_unavailable" });
    expect(check(parsed, "state-dir")?.status).toBe("ok");
  }, 20_000);
});

describe("doctor MCP checks", () => {
  it("reports mcp, mcp-servers and mcp-oauth as none when no MCP is configured", async () => {
    const env = fixture();
    const { code, parsed } = await doctor(env);

    expect(code).toBe(0);
    expect(check(parsed, "mcp")).toMatchObject({ status: "ok", detail: "none" });
    expect(check(parsed, "mcp-servers")).toMatchObject({ status: "ok", detail: "none" });
    expect(check(parsed, "mcp-oauth")).toMatchObject({ status: "ok", detail: "none" });
  }, 20_000);

  it("parses an explicit --mcp-config document and reports declarations without leaking values", async () => {
    const env = fixture();
    const config = path.join(root(), "mcp.json");
    writeFileSync(config, JSON.stringify({
      schemaVersion: 1,
      servers: [
        { name: "local", command: "nexora-mcp-fixture-does-not-exist", args: ["--secret-arg"], env: { SERVICE_TOKEN: "env-secret-value" }, readOnly: true, tools: ["echo"] },
        { name: "remote", url: "https://mcp.example.com/mcp?token=query-secret", headers: { authorization: "Bearer header-secret-value" } },
      ],
    }));

    const { code, parsed } = await doctor(env, ["--mcp-config", config]);

    expect(code).toBe(0);
    expect(check(parsed, "mcp")).toMatchObject({ status: "ok", detail: "2 servers (1 stdio, 1 http)" });
    expect(check(parsed, "mcp-servers")).toMatchObject({
      status: "ok",
      detail: "local=stdio/ro/30000ms/tools=1; remote=http/rw/30000ms/tools=all",
    });
    expect(check(parsed, "mcp-oauth")).toMatchObject({ status: "ok", detail: "none" });

    const text = env.stdout.lines.join("");
    for (const secret of ["env-secret-value", "header-secret-value", "query-secret", "--secret-arg", "mcp.example.com", "nexora-mcp-fixture-does-not-exist"]) {
      expect(text).not.toContain(secret);
    }
    expect(env.stderr.lines).toEqual([]);
  }, 20_000);

  it("fails the mcp check with a fixed code on an unreadable or invalid document", async () => {
    const unreadable = fixture();
    const missing = await doctor(unreadable, ["--mcp-config", path.join(root(), "missing.json")]);
    expect(missing.code).toBe(1);
    expect(check(missing.parsed, "mcp")).toMatchObject({ status: "fail", detail: "mcp_config_unreadable" });
    expect(check(missing.parsed, "mcp-servers")).toMatchObject({ detail: "none" });

    const invalidPath = path.join(root(), "bad.json");
    writeFileSync(invalidPath, JSON.stringify({ schemaVersion: 1, servers: [{ name: "Bad Name", command: "node" }] }));
    const invalid = fixture();
    const bad = await doctor(invalid, ["--mcp-config", invalidPath]);
    expect(bad.code).toBe(1);
    expect(check(bad.parsed, "mcp")).toMatchObject({ status: "fail", detail: "mcp_config_invalid" });
  }, 20_000);

  it("reports OAuth credential state via loginState without leaking tokens or paths", async () => {
    const env = fixture();
    const config = path.join(root(), "oauth.json");
    writeFileSync(config, JSON.stringify({
      schemaVersion: 1,
      servers: [{ name: "remote", url: "https://mcp.example.com/", auth: { type: "oauth" } }],
    }));

    const before = await doctor(env, ["--mcp-config", config]);
    expect(before.code).toBe(0);
    expect(check(before.parsed, "mcp-oauth")).toMatchObject({ status: "warn", detail: "0 authenticated, 1 needs-login" });

    const key = deriveMcpOAuthKey("remote", "https://mcp.example.com/");
    const directory = path.join(env.home, ".nexora", "mcp-oauth");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(directory, `${key}.json`), JSON.stringify({
      version: 1,
      serverName: "remote",
      resource: "https://mcp.example.com/",
      updatedAt: Date.now(),
      tokens: { accessToken: "dummy-access-token-secret", tokenType: "Bearer" },
    }), { mode: 0o600 });

    // Fresh sinks: the shared OutputSink would otherwise parse the first run's line.
    const afterEnv = { ...env, stdout: new OutputSink(), stderr: new OutputSink() };
    const after = await doctor(afterEnv, ["--mcp-config", config]);
    expect(after.code).toBe(0);
    expect(check(after.parsed, "mcp-oauth")).toMatchObject({ status: "ok", detail: "1 authenticated, 0 needs-login" });

    for (const text of [env.stdout.lines.join(""), afterEnv.stdout.lines.join("")]) {
      expect(text).not.toContain("dummy-access-token-secret");
      expect(text).not.toContain(directory);
      expect(text).not.toContain(`${key}.json`);
    }
  }, 20_000);

  it("detects MCP servers declared in the user config layer", async () => {
    const env = fixture();
    mkdirSync(path.join(env.home, ".nexora"), { mode: 0o700 });
    writeFileSync(path.join(env.home, ".nexora", "config.jsonc"), JSON.stringify({
      schemaVersion: 1,
      mcp: { servers: [{ name: "user-srv", command: "node", args: ["-e", "0"], readOnly: true }] },
    }), { mode: 0o600 });

    const { code, parsed } = await doctor(env);

    expect(code).toBe(0);
    expect(check(parsed, "mcp")).toMatchObject({ status: "ok", detail: "1 servers (1 stdio, 0 http)" });
    expect(check(parsed, "mcp-servers")).toMatchObject({ status: "ok", detail: "user-srv=stdio/ro/30000ms/tools=all" });
  }, 20_000);
});
