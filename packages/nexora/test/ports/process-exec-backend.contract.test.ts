import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ExecaProcessExecBackend } from "../../src/adapters/process/execa-process-exec-backend.js";
import type { ProcessExecBackend } from "../../src/ports/process-exec-backend.js";

let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  tempRoots = [];
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-process-contract-"));
  tempRoots.push(root);
  return root;
}

function backend(): ProcessExecBackend {
  return new ExecaProcessExecBackend();
}

function baseRequest(overrides: Partial<Parameters<ProcessExecBackend["execute"]>[0]> = {}) {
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

describe("ProcessExecBackend contract", () => {
  it("passes structured argv without shell expansion", async () => {
    const result = await backend().execute(baseRequest({
      argv: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "$HOME; echo injected", "hello 世界"],
    }));

    expect(result.status).toBe("completed");
    expect(JSON.parse(result.stdout.trim())).toEqual(["$HOME; echo injected", "hello 世界"]);
  });

  it("caps stdout and stderr independently", async () => {
    const result = await backend().execute(baseRequest({
      argv: ["-e", "process.stdout.write('abcdef'); process.stderr.write('uvwxyz')"],
      output: { maxStdoutBytes: 3, maxStderrBytes: 4 },
    }));

    expect(result).toMatchObject({
      status: "completed",
      stdout: "abc",
      stderr: "uvwx",
      truncated: { stdout: true, stderr: true },
    });
  });

  it("returns confirmed cancellation on POSIX timeout and uncertain on Windows timeout", async () => {
    const result = await backend().execute(baseRequest({
      argv: ["-e", "setTimeout(() => {}, 10_000)"],
      timeoutMs: 10,
    }));

    if (process.platform === "win32") {
      expect(result).toMatchObject({ status: "uncertain", reasonCode: "timeout_process_tree_unconfirmed" });
    } else {
      expect(result).toMatchObject({ status: "cancelled", reason: "timeout", confirmed: true });
    }
  });

  it("returns confirmed cancellation on POSIX AbortSignal and uncertain on Windows AbortSignal", async () => {
    const controller = new AbortController();
    const promise = backend().execute(baseRequest({
      argv: ["-e", "setTimeout(() => {}, 10_000)"],
      signal: controller.signal,
    }));
    controller.abort(new Error("stop"));

    if (process.platform === "win32") {
      await expect(promise).resolves.toMatchObject({ status: "uncertain", reasonCode: "cancelled_process_tree_unconfirmed" });
    } else {
      await expect(promise).resolves.toMatchObject({ status: "cancelled", reason: "cancelled", confirmed: true });
    }
  });

  it("returns failed_to_start for missing programs", async () => {
    const result = await backend().execute(baseRequest({ program: path.join(tempRoot(), "missing-binary") }));

    expect(result).toMatchObject({ status: "failed_to_start", error: { code: "process_failed_to_start" } });
  });

  it("reports non-zero exits as completed process results", async () => {
    const result = await backend().execute(baseRequest({ argv: ["-e", "process.exit(7)"] }));

    expect(result).toMatchObject({ status: "completed", exitCode: 7 });
  });
});
