import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli, type CliIo } from "../src/cli/run-cli.js";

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

describe("doctor/config/auth skeletons", () => {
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
    // Windows state storage fails closed until a verified private ACL hook
    // exists (ADR-0032); doctor must surface that instead of reporting ok.
    const windows = process.platform === "win32";

    expect(await runCli(["doctor", "--state-dir", root], output.io, "0.0.0")).toBe(windows ? 1 : 0);
    const report = parseSingleLine(output.stdout());
    const checks = report["checks"] as Array<{ id: string; status: string; detail: string }>;
    const stateDirectory = checks.find((check) => check.id === "state-dir");
    if (windows) {
      expect(report["ok"]).toBe(false);
      expect(stateDirectory?.status).toBe("fail");
      expect(stateDirectory?.detail).toContain("ACL");
    } else {
      expect(stateDirectory?.status).toBe("ok");
      expect(checks.find((check) => check.id === "storage")?.status).toBe("warn");
    }
  }, 30_000);

  it("prints the effective configuration with its source", async () => {
    const output = createIo();
    const root = stateRoot();

    expect(await runCli(["config", "--state-dir", root], output.io, "0.0.0")).toBe(0);
    expect(parseSingleLine(output.stdout())).toMatchObject({
      type: "config",
      source: "defaults",
      stateDir: root,
      configRevision: "config-1",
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
      expect(output.stderr()).toContain("Unknown");
      expect(output.stdout()).toBe("");
    }
  });
});
