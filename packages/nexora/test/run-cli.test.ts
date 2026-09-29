import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { runCli, type CliIo } from "../src/cli/run-cli.js";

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

  it("rejects non-fake exec", async () => {
    const output = createIo();

    expect(await runCli(["exec", "hello"], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("nexora exec is only available");
  });

  it("rejects unsupported arguments", async () => {
    const output = createIo();

    expect(await runCli(["unknown"], output.io, "0.0.0")).toBe(2);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("Unknown argument: unknown");
  });
});
