import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { runCli, type CliIo } from "../src/cli/run-cli.js";

function digest(filePath: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(readFileSync(filePath)).digest("hex")}`;
}

function scriptedPatch(relativePath: string, expectedSha256: string, find = "world", replace = "nexora"): string {
  return JSON.stringify({
    name: "apply_patch",
    arguments: {
      changes: [{ relativePath, expectedSha256, find, replace }],
    },
  });
}

function createIo(): { io: CliIo; stdout: () => string; stderr: () => string } {
  let stdout = "";
  let stderr = "";

  return {
    io: {
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("runCli", () => {
  it("shows help when no arguments are provided", async () => {
    const output = createIo();

    expect(await runCli([], output.io, "0.0.0")).toBe(0);
    expect(output.stdout()).toContain("Usage:\n  nexora [options]");
    expect(output.stderr()).toBe("");
  });

  it("shows help for --help", async () => {
    const output = createIo();

    expect(await runCli(["--help"], output.io, "0.0.0")).toBe(0);
    expect(output.stdout()).toContain("Nexora Code");
  });

  it("shows the package version for --version", async () => {
    const output = createIo();

    expect(await runCli(["--version"], output.io, "1.2.3")).toBe(0);
    expect(output.stdout()).toBe("1.2.3\n");
  });

  it("supports the short version flag", async () => {
    const output = createIo();

    expect(await runCli(["-v"], output.io, "1.2.3")).toBe(0);
    expect(output.stdout()).toBe("1.2.3\n");
  });

  it("runs the side-effect-free fake exec preview", async () => {
    const output = createIo();

    expect(await runCli(["exec", "--fake", "hello"], output.io, "0.0.0")).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({
      protocol: "nexora.public.draft",
      version: 0,
      type: "turn",
      status: "completed",
    });
    expect(output.stdout()).not.toContain("hello");
    expect(output.stderr()).toBe("");
  });

  it("fails closed when the fake exec thread lock is already held", async () => {
    const previousState = process.env.NEXORA_STATE_DIR;
    const previousThread = process.env.NEXORA_FAKE_THREAD_ID;
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-lock-"));
    process.env.NEXORA_STATE_DIR = stateRoot;
    process.env.NEXORA_FAKE_THREAD_ID = "locked";
    mkdirSync(path.join(stateRoot, "threads", "thread-fake-exec-locked", ".nexora-lock"), {
      recursive: true,
      mode: 0o700,
    });
    const output = createIo();

    try {
      expect(await runCli(["exec", "--fake", "hello"], output.io, "0.0.0")).toBe(1);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).toContain("Thread lock is already held");
    } finally {
      process.env.NEXORA_STATE_DIR = previousState;
      process.env.NEXORA_FAKE_THREAD_ID = previousThread;
    }
  });

  it("runs the read-only workspace exec preview", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-readonly-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-readonly-state-"));
    writeFileSync(path.join(root, "prompt.txt"), "hello from disk");

    expect(await runCli(["exec", "--workspace", root, "--state-dir", stateRoot, "prompt.txt"], output.io, "0.0.0")).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({
      protocol: "nexora.public.draft",
      version: 0,
      type: "turn",
      status: "completed",
    });
    expect(output.stdout()).not.toContain("hello from disk");
    expect(output.stderr()).toBe("");
  });

  it("requires explicit apply_patch opt-in for scripted patch calls", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-denied-"));
    const target = path.join(root, "a.txt");
    writeFileSync(target, "hello\nworld\n");

    expect(await runCli(["exec", "--workspace", root, "--scripted-tool-call", scriptedPatch("a.txt", digest(target))], output.io, "0.0.0")).toBe(2);
    expect(readFileSync(target, "utf8")).toBe("hello\nworld\n");
    expect(output.stderr()).toContain("--scripted-tool-call requires --allow-apply-patch");
  });

  it("runs an explicitly authorized scripted apply_patch call", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-state-"));
    const target = path.join(root, "a.txt");
    writeFileSync(target, "hello\nworld\n");

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--scripted-tool-call",
      scriptedPatch("a.txt", digest(target)),
    ], output.io, "0.0.0")).toBe(1);

    expect(readFileSync(target, "utf8")).toBe("hello\nworld\n");
    expect(JSON.parse(output.stdout())).toMatchObject({ status: "completed" });
    expect(output.stderr()).toContain("production_durability_unverified");
  });

  it("runs an explicitly authorized scripted multi-file apply_patch call", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-multi-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-multi-state-"));
    const first = path.join(root, "a.txt");
    const second = path.join(root, "b.txt");
    writeFileSync(first, "hello\nworld\n");
    writeFileSync(second, "goodbye\nworld\n");
    const toolCall = JSON.stringify({
      name: "apply_patch",
      arguments: {
        changes: [
          { relativePath: "a.txt", expectedSha256: digest(first), find: "world", replace: "nexora" },
          { relativePath: "b.txt", expectedSha256: digest(second), find: "world", replace: "agent" },
        ],
      },
    });

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--scripted-tool-call",
      toolCall,
    ], output.io, "0.0.0")).toBe(1);

    expect(readFileSync(first, "utf8")).toBe("hello\nworld\n");
    expect(readFileSync(second, "utf8")).toBe("goodbye\nworld\n");
    expect(JSON.parse(output.stdout())).toMatchObject({ status: "completed" });
    expect(output.stderr()).toContain("production_durability_unverified");
  });

  it("does not write when scripted apply_patch preimage mismatches", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-mismatch-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-mismatch-state-"));
    const target = path.join(root, "a.txt");
    writeFileSync(target, "hello\nworld\n");

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--scripted-tool-call",
      scriptedPatch("a.txt", "sha256:0000000000000000000000000000000000000000000000000000000000000000"),
    ], output.io, "0.0.0")).toBe(1);

    expect(readFileSync(target, "utf8")).toBe("hello\nworld\n");
    expect(output.stderr()).toContain("production_durability_unverified");
  });

  it("does not write outside the workspace for scripted apply_patch", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-escape-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-escape-state-"));
    const outside = path.join(mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-outside-")), "outside.txt");
    writeFileSync(path.join(root, "a.txt"), "hello\nworld\n");
    writeFileSync(outside, "hello\nworld\n");

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--scripted-tool-call",
      scriptedPatch("../outside.txt", digest(outside)),
    ], output.io, "0.0.0")).toBe(0);

    expect(readFileSync(outside, "utf8")).toBe("hello\nworld\n");
  });

  it("does not expose node_exec through scripted CLI calls", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-node-exec-"));

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--allow-apply-patch",
      "--scripted-tool-call",
      JSON.stringify({ name: "node_exec", arguments: { program: process.execPath, argv: ["--version"] } }),
    ], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("--scripted-tool-call only supports apply_patch");
  });

  it("rejects malformed exec arguments", async () => {
    const output = createIo();

    expect(await runCli(["exec", "--unknown", "hello"], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("Unknown exec option");
  });

  it("rejects unsupported arguments", async () => {
    const output = createIo();

    expect(await runCli(["unknown"], output.io, "0.0.0")).toBe(2);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("Unknown argument: unknown");
  });
});
