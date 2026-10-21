import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ExecaProcessExecBackend } from "../../../src/adapters/process/execa-process-exec-backend.js";

let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  tempRoots = [];
  delete process.env.NEXORA_EXEC_TEST_SECRET;
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-execa-backend-"));
  tempRoots.push(root);
  return root;
}

function request(overrides: Partial<Parameters<ExecaProcessExecBackend["execute"]>[0]> = {}) {
  return {
    program: process.execPath,
    argv: ["-e", "console.log('ok')"],
    cwd: tempRoot(),
    timeoutMs: 5_000,
    output: { maxStdoutBytes: 1024, maxStderrBytes: 1024 },
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("ExecaProcessExecBackend", () => {
  it("uses shell:false so shell metacharacters are argv data", async () => {
    const backend = new ExecaProcessExecBackend();
    const result = await backend.execute(request({
      argv: ["-e", "console.log(process.argv[1])", "$HOME; echo injected"],
    }));

    expect(result.status).toBe("completed");
    expect(result.stdout.trim()).toBe("$HOME; echo injected");
  });

  it("does not inherit host environment by default", async () => {
    process.env.NEXORA_EXEC_TEST_SECRET = "secret";
    const backend = new ExecaProcessExecBackend();
    const result = await backend.execute(request({
      argv: ["-e", "console.log(process.env.NEXORA_EXEC_TEST_SECRET ?? 'missing')"],
    }));

    expect(result.status).toBe("completed");
    expect(result.stdout.trim()).toBe("missing");
  });

  it("returns bounded output without unbounded accumulation", async () => {
    const backend = new ExecaProcessExecBackend();
    const result = await backend.execute(request({
      argv: ["-e", "process.stdout.write('x'.repeat(100)); process.stderr.write('y'.repeat(100))"],
      output: { maxStdoutBytes: 5, maxStderrBytes: 6 },
    }));

    expect(result).toMatchObject({ stdout: "xxxxx", stderr: "yyyyyy", truncated: { stdout: true, stderr: true } });
  });

  it("does not spawn when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const backend = new ExecaProcessExecBackend();

    const result = await backend.execute(request({
      argv: ["-e", "console.log('should-not-run')"],
      signal: controller.signal,
    }));

    expect(result).toMatchObject({ status: "cancelled", reason: "cancelled", confirmed: true, stdout: "" });
  });

  it("returns uncertain promptly when process-tree termination cannot be confirmed", async () => {
    const backend = new ExecaProcessExecBackend({
      terminationGraceMs: 0,
      terminatorHooks: {
        wait: async () => undefined,
        kill: () => true,
      },
    });

    await expect(backend.execute(request({
      argv: ["-e", "setTimeout(() => {}, 500)"],
      timeoutMs: 1,
    }))).resolves.toMatchObject({ status: "uncertain", reasonCode: "descendant_process_survived" });
  });

  it("confirms POSIX process-group termination and keeps Windows best-effort uncertain", async () => {
    const backend = new ExecaProcessExecBackend({ terminationGraceMs: 10 });
    const timeoutResult = await backend.execute(request({ argv: ["-e", "setTimeout(() => {}, 10_000)"], timeoutMs: 10 }));
    if (process.platform === "win32") {
      expect(timeoutResult).toMatchObject({ status: "uncertain", reasonCode: "timeout_process_tree_unconfirmed" });
    } else {
      expect(timeoutResult).toMatchObject({ status: "cancelled", reason: "timeout", confirmed: true, termination: { method: "posix_process_group" } });
    }

    const controller = new AbortController();
    const promise = backend.execute(request({ argv: ["-e", "setTimeout(() => {}, 10_000)"], signal: controller.signal }));
    controller.abort();
    if (process.platform === "win32") {
      await expect(promise).resolves.toMatchObject({ status: "uncertain", reasonCode: "cancelled_process_tree_unconfirmed" });
    } else {
      await expect(promise).resolves.toMatchObject({ status: "cancelled", reason: "cancelled", confirmed: true, termination: { method: "posix_process_group" } });
    }
  });
});
