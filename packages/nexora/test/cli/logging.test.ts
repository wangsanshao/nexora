import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli, type CliRunOptions } from "../../src/cli/run-cli.js";
import { OutputSink } from "../app-server/harness.js";

const roots: string[] = [];
const posixIt = it.runIf(process.platform !== "win32");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Env {
  readonly home: string;
  readonly logs: string;
  readonly options: CliRunOptions;
  readonly stdout: OutputSink;
  readonly stderr: OutputSink;
}

function fixture(level: string | undefined): Env {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-log-"));
  roots.push(root);
  const home = path.join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  return {
    home,
    logs: path.join(home, ".nexora", "logs"),
    options: {
      configuration: { homeDirectory: home, environment: level === undefined ? {} : { NEXORA_LOG_LEVEL: level } },
      projection: { enabled: false },
    },
    stdout: new OutputSink(),
    stderr: new OutputSink(),
  };
}

function logRecords(directory: string): { readonly file: string; readonly records: Array<Record<string, unknown>> } {
  const names = readdirSync(directory).filter((name) => name.endsWith(".log"));
  expect(names).toHaveLength(1);
  const file = path.join(directory, names[0]!);
  const records = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { file, records };
}

describe("invocation logging", () => {
  it("writes nothing when logging is not enabled", async () => {
    const env = fixture(undefined);
    expect(await runCli(["exec", "--fake", "hello"], { stdout: env.stdout, stderr: env.stderr }, "test", env.options)).toBe(0);
    expect(existsSync(env.logs)).toBe(false);
  });

  it("records the invocation without touching stdout", async () => {
    const env = fixture("debug");
    expect(await runCli(["exec", "--fake", "hello"], { stdout: env.stdout, stderr: env.stderr }, "test", env.options)).toBe(0);

    expect(env.stdout.lines.join("")).not.toContain("invocation.");
    const { records } = logRecords(env.logs);
    expect(records[0]).toMatchObject({ event: "invocation.started", level: "debug", mode: "exec" });
    expect(records.at(-1)).toMatchObject({ event: "invocation.completed", code: 0 });
    expect(records.every((record) => typeof record["invocationId"] === "string")).toBe(true);
  }, 20_000);

  it("never logs prompts, images or credentials and keeps Turn accounting", async () => {
    const env = fixture("debug");
    const prompt = "explain sk-abcdefghijklmnopqrstuvwx without leaking this plan";
    expect(await runCli(["exec", "--fake", prompt], { stdout: env.stdout, stderr: env.stderr }, "test", env.options)).toBe(0);

    const { records } = logRecords(env.logs);
    const contents = readFileSync(path.join(env.logs, readdirSync(env.logs)[0]!), "utf8");
    expect(contents).not.toContain("leaking this plan");
    expect(contents).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(contents).not.toContain("explain");

    expect(records.some((record) => record["event"] === "turn.started")).toBe(true);
    expect(records.some((record) => record["event"] === "model.request.completed")).toBe(true);
    expect(records.find((record) => record["event"] === "turn.completed")).toMatchObject({ status: "completed" });
    const turn = records.find((record) => record["event"] === "turn.started");
    expect(turn).toMatchObject({ threadId: expect.any(String), turnId: expect.any(String), imageCount: 0 });
  }, 20_000);

  posixIt("writes private files inside a private directory", async () => {
    const env = fixture("debug");
    expect(await runCli(["exec", "--fake", "hello"], { stdout: env.stdout, stderr: env.stderr }, "test", env.options)).toBe(0);
    const { file } = logRecords(env.logs);
    expect(statSync(env.logs).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }, 20_000);

  it("keeps the command working when the log directory cannot be created", async () => {
    const env = fixture("debug");
    mkdirSync(path.join(env.home, ".nexora"), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(env.home, ".nexora", "logs"), "not a directory");

    expect(await runCli(["exec", "--fake", "hello"], { stdout: env.stdout, stderr: env.stderr }, "test", env.options)).toBe(0);
    expect(env.stdout.lines.join("")).toContain("protocol");
    expect(statSync(path.join(env.home, ".nexora", "logs")).isFile()).toBe(true);
  }, 20_000);
});
