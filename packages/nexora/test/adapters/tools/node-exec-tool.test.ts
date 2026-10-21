import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createNodeExecTool } from "../../../src/adapters/tools/node-exec-tool.js";
import { executeToolWithEnvelope } from "../../../src/application/tools/tool-execution-envelope.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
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

  it("executes structured argv through the backend", async () => {
    const root = workspace();
    const backend = new FakeProcessBackend();
    const tool = createNodeExecTool({ workspaceRoot: root, backend });

    await expect(tool.execute({ program: "/bin/echo", argv: ["hello world"], cwd: "src", timeoutMs: 1000 }, { signal: new AbortController().signal })).resolves.toMatchObject({
      status: "completed",
      stdout: "ok",
    });
    expect(backend.requests[0]).toMatchObject({ program: "/bin/echo", argv: ["hello world"], timeoutMs: 1000 });
    expect(backend.requests[0]?.cwd).toBe(path.join(root, "src"));
  });

  it("binds and revalidates cwd without stdout or stderr", async () => {
    const root = workspace();
    const tool = createNodeExecTool({ workspaceRoot: root, backend: new FakeProcessBackend() });
    const binding = await Promise.resolve(tool.prepareIntentBinding?.({ program: "node", argv: [], cwd: "src", timeoutMs: 1000 }, { signal: new AbortController().signal }));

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
    await expect(tool.execute({ program: "node", argv: [], cwd: "link", timeoutMs: 1000 }, { signal: new AbortController().signal })).resolves.toMatchObject({
      status: "failed_before_start",
      error: { code: "symlink_not_allowed" },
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
      input: { program: "node", argv: [], cwd: ".", timeoutMs: 1000 },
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
      input: { program: "node", argv: [], cwd: ".", timeoutMs: 1000 },
      execute: tool.execute,
      signal: new AbortController().signal,
    })).resolves.toMatchObject({
      status: "uncertain",
      output: { reasonCode: "timeout_process_tree_unconfirmed" },
    });
  });
});
