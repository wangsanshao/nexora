import { chmodSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { ExecaProcessExecBackend } from "../../../src/adapters/process/execa-process-exec-backend.js";
import { createNodeExecTool } from "../../../src/adapters/tools/node-exec-tool.js";
import { executeToolWithEnvelope } from "../../../src/application/tools/tool-execution-envelope.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { threadId } from "../../../src/domain/model.js";
import type { ProcessExecBackend, ProcessExecRequest, ProcessExecResult } from "../../../src/ports/process-exec-backend.js";

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-node-exec-"));
  mkdirSync(path.join(root, "src"));
  return root;
}

class FakeProcessBackend implements ProcessExecBackend {
  readonly backend = { kind: "process" as const, revision: "execa:v2" };
  result: ProcessExecResult = {
    status: "completed",
    durationMs: 1,
    exitCode: 0,
    signal: null,
    stderr: "",
    stdout: "ok",
    truncated: { stdout: false, stderr: false },
  };
  requests: ProcessExecRequest[] = [];

  async execute(request: ProcessExecRequest): Promise<ProcessExecResult> {
    this.requests.push(request);
    return this.result;
  }
}

describe("createNodeExecTool", () => {
  it("executes the prepared launcher/cwd/argv even when the input object changes", async () => {
    const root = workspace();
    const backend = new FakeProcessBackend();
    const tool = createNodeExecTool({ workspaceRoot: root, backend });
    const input = { program: process.execPath, argv: ["original"], cwd: "src", timeoutMs: 1000 };
    const binding = await tool.prepareIntentBinding!(input, { signal: new AbortController().signal });
    input.program = "/unbound-program";
    input.cwd = ".";
    input.argv[0] = "changed";
    await binding.execute!({ signal: new AbortController().signal });
    expect(backend.requests[0]).toMatchObject({ program: process.execPath, argv: ["original"], cwd: path.join(root, "src") });
  });

  it.skipIf(process.platform === "win32")("fails closed when the approved executable is replaced", async () => {
    const root = workspace();
    const program = path.join(root, "launcher");
    writeFileSync(program, "#!/usr/bin/env node\n");
    chmodSync(program, 0o755);
    const backend = new FakeProcessBackend();
    const tool = createNodeExecTool({ workspaceRoot: root, backend });
    const binding = await tool.prepareIntentBinding!({ program, argv: [], cwd: ".", timeoutMs: 1000 }, { signal: new AbortController().signal });
    renameSync(program, `${program}.old`);
    writeFileSync(program, "#!/bin/sh\n");
    chmodSync(program, 0o755);
    await expect(binding.execute!({ signal: new AbortController().signal })).rejects.toThrow("Executable changed");
    expect(backend.requests).toHaveLength(0);
  });

  it("rejects Windows bare names, cmd/bat shims, renamed scripts and indirect launchers", async () => {
    const root = workspace();
    const fakeExe = path.join(root, "node.exe");
    writeFileSync(fakeExe, "@echo injected");
    const backend = new FakeProcessBackend();
    const tool = createNodeExecTool({ workspaceRoot: root, backend, platform: "win32" });
    for (const program of ["node", "npm", "npm.cmd", path.join(root, "npm.bat"), fakeExe]) {
      await expect(executeToolWithEnvelope({ input: { program, argv: [], cwd: ".", timeoutMs: 1000 }, execute: tool.execute, signal: new AbortController().signal })).resolves.toMatchObject({ status: "error", output: { status: "failed_before_start" } });
    }
    expect(backend.requests).toHaveLength(0);
  });

  it.each(["failed_to_start", "nonzero"])("maps backend %s to an error envelope retaining bounded output", async (scenario) => {
    const backend = new FakeProcessBackend();
    backend.result = scenario === "failed_to_start" ? {
      status: "failed_to_start", durationMs: 1, error: { code: "process_failed_to_start", message: "missing" }, stdout: "", stderr: "", truncated: { stdout: false, stderr: false },
    } : { ...backend.result, status: "completed", exitCode: 7, signal: null };
    const tool = createNodeExecTool({ workspaceRoot: workspace(), backend });
    await expect(executeToolWithEnvelope({ input: { program: process.execPath, argv: [], cwd: ".", timeoutMs: 1000 }, execute: tool.execute, signal: new AbortController().signal })).resolves.toMatchObject({ status: "error", output: { status: scenario === "nonzero" ? "completed" : "failed_to_start" } });
  });

  it("commits only complete capped capture, and never claims an artifact on quota/I/O failure", async () => {
    const backend = new FakeProcessBackend();
    backend.result = { ...backend.result, stdout: "headtail", truncated: { stdout: true, stderr: false }, capture: { stdout: Buffer.from("full-output"), stderr: Buffer.alloc(0), complete: { stdout: true, stderr: true } } };
    const tool = createNodeExecTool({ workspaceRoot: workspace(), backend, maxStdoutBytes: 8 });
    const reference = { schemaVersion: 1 as const, artifactId: "sha256:test" as const, threadId: threadId("thread-test"), hash: "sha256:test" as const, relativePath: "artifact", sizeBytes: 11 };
    const output = await tool.execute({ program: process.execPath, argv: [], cwd: ".", timeoutMs: 1000 }, {
      signal: new AbortController().signal,
      commitArtifact: async (bytes) => { expect(Buffer.from(bytes).toString()).toBe("full-output"); return reference; },
    });
    expect(output).toMatchObject({ artifacts: { stdout: { saved: true, complete: true, reference } } });
    expect(output).not.toHaveProperty("capture");
    await expect(tool.execute({ program: process.execPath, argv: [], cwd: ".", timeoutMs: 1000 }, {
      signal: new AbortController().signal, commitArtifact: async () => { throw new Error("quota exhausted"); },
    })).resolves.toMatchObject({ artifacts: { stdout: { saved: false, reason: "capture_commit_failed" } } });
    backend.result = { ...backend.result, capture: { stdout: Buffer.from("partial"), stderr: Buffer.alloc(0), complete: { stdout: false, stderr: true } } };
    await expect(tool.execute({ program: process.execPath, argv: [], cwd: ".", timeoutMs: 1000 }, {
      signal: new AbortController().signal, commitArtifact: async () => { throw new Error("must not commit incomplete capture"); },
    })).resolves.toMatchObject({ artifacts: { stdout: { saved: false, reason: "capture_incomplete_or_exceeded" } } });
  });
  it("registers process/exclusive metadata", () => {
    const root = workspace();
    const registry = new ToolRegistry();
    registry.register(createNodeExecTool({ workspaceRoot: root, backend: new FakeProcessBackend() }));

    expect(registry.snapshot().resolve("node_exec")).toMatchObject({
      sideEffect: "process",
      concurrency: "exclusive",
      backend: { kind: "process", revision: "execa:v2" },
    });
  });

  it("runs a light real command end-to-end through the execa backend", async () => {
    const root = workspace();
    const tool = createNodeExecTool({ workspaceRoot: root, backend: new ExecaProcessExecBackend() });

    const output = await tool.execute({ program: process.execPath, argv: ["--version"], cwd: ".", timeoutMs: 5000 }, { signal: new AbortController().signal });

    expect(output).toMatchObject({ status: "completed", exitCode: 0 });
    expect((output as { stdout: string }).stdout.trim()).toMatch(/^v\d+\./);
  });

  it("executes structured argv through the backend", async () => {
    const root = workspace();
    const backend = new FakeProcessBackend();
    const tool = createNodeExecTool({ workspaceRoot: root, backend });

    await expect(tool.execute({ program: process.execPath, argv: ["hello world"], cwd: "src", timeoutMs: 1000 }, { signal: new AbortController().signal })).resolves.toMatchObject({
      status: "completed",
      stdout: "ok",
    });
    expect(backend.requests[0]).toMatchObject({ program: process.execPath, argv: ["hello world"], timeoutMs: 1000 });
    expect(backend.requests[0]?.cwd).toBe(path.join(root, "src"));
  });

  it("binds and revalidates cwd without stdout or stderr", async () => {
    const root = workspace();
    const tool = createNodeExecTool({ workspaceRoot: root, backend: new FakeProcessBackend() });
    const binding = await Promise.resolve(tool.prepareIntentBinding?.({ program: process.execPath, argv: [], cwd: "src", timeoutMs: 1000 }, { signal: new AbortController().signal }));

    expect(binding?.preconditions).toMatchObject({
      kind: "process_exec_cwd",
      relativePath: "src",
      shell: false,
      timeoutMs: 1000,
    });
    expect(JSON.stringify(binding?.preconditions)).not.toContain("stdout");
    expect(JSON.stringify(binding?.preconditions)).not.toContain("stderr");
  });

  it("rejects invalid schema values and unsafe cwd", async () => {
    const root = workspace();
    const outside = mkdtempSync(path.join(tmpdir(), "nexora-node-exec-outside-"));
    symlinkSync(outside, path.join(root, "src", "link"), "dir");
    const tool = createNodeExecTool({ workspaceRoot: root, cwd: "src", backend: new FakeProcessBackend() });

    expect(() => tool.input.parse({ command: "echo hi" })).toThrow("unknown node_exec field");
    expect(() => tool.input.parse({ program: "" })).toThrow("program must not be empty");
    expect(() => tool.input.parse({ program: "node", argv: "--version" })).toThrow("argv must be an array");
    expect(() => tool.input.parse({ program: "node", timeoutMs: 0 })).toThrow("timeoutMs");
    await expect(executeToolWithEnvelope({ input: { program: "node", argv: [], cwd: "link", timeoutMs: 1000 }, execute: tool.execute, signal: new AbortController().signal })).resolves.toMatchObject({
      status: "error", output: { status: "failed_before_start", error: { code: "symlink_not_allowed" } },
    });
  });

  it("maps backend confirmed cancellation to envelope cancelled status", async () => {
    const root = workspace();
    const backend = new FakeProcessBackend();
    backend.result = {
      status: "cancelled",
      confirmed: true,
      durationMs: 1,
      exitCode: null,
      reason: "cancelled",
      signal: null,
      stderr: "",
      stdout: "",
      termination: {
        confirmed: true,
        method: "posix_process_group",
        probe: "process_group_gone",
        reason: "cancelled",
        rootPid: 123,
      },
      truncated: { stdout: false, stderr: false },
    };
    const tool = createNodeExecTool({ workspaceRoot: root, backend });

    await expect(executeToolWithEnvelope({
      input: { program: process.execPath, argv: [], cwd: ".", timeoutMs: 1000 },
      execute: tool.execute,
      signal: new AbortController().signal,
    })).resolves.toMatchObject({
      status: "cancelled",
      output: { status: "cancelled", confirmed: true },
    });
  });

  it("maps backend uncertain results to envelope uncertain status", async () => {
    const root = workspace();
    const backend = new FakeProcessBackend();
    backend.result = {
      status: "uncertain",
      durationMs: 1,
      exitCode: null,
      reasonCode: "timeout_process_tree_unconfirmed",
      signal: null,
      stderr: "",
      stdout: "",
      truncated: { stdout: false, stderr: false },
    };
    const tool = createNodeExecTool({ workspaceRoot: root, backend });

    await expect(executeToolWithEnvelope({
      input: { program: process.execPath, argv: [], cwd: ".", timeoutMs: 1000 },
      execute: tool.execute,
      signal: new AbortController().signal,
    })).resolves.toMatchObject({
      status: "uncertain",
      output: { reasonCode: "timeout_process_tree_unconfirmed" },
    });
  });
});
