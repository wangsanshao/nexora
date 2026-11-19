import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";

const injection = vi.hoisted(() => ({ run: undefined as (() => unknown) | undefined }));
vi.mock("execa", async (importOriginal) => {
  const actual = await importOriginal<typeof import("execa")>();
  return { ...actual, execa: (...args: unknown[]) => injection.run ? injection.run() : Reflect.apply(actual.execa, undefined, args) };
});

import { ExecaProcessExecBackend } from "../../../src/adapters/process/execa-process-exec-backend.js";

let tempRoots: string[] = [];

afterEach(() => {
  injection.run = undefined;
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
  it("tears down and reports uncertain, not failed_to_start, after a spawned adapter failure", async () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref: vi.fn() });
    injection.run = () => Object.assign(Promise.reject(new Error("stream IO failed")), { pid: 123, nodeChildProcess: child });
    const signals: Array<string | number | undefined> = [];
    const result = await new ExecaProcessExecBackend({ platform: "linux", terminationGraceMs: 0, terminatorHooks: {
      wait: async () => {}, kill(_pid, signal) {
        signals.push(signal);
        if (signal === 0) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      },
    } }).execute(request());
    expect(result).toMatchObject({ status: "uncertain", reasonCode: "process_adapter_failed", termination: { reason: "adapter_failure", confirmed: true } });
    expect(signals).toEqual(["SIGTERM", 0]);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
    expect(child.listenerCount("spawn")).toBe(0);
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it.each(["completed", "missing"])("lets its independent host exit naturally after %s", async (scenario) => {
    const result = await execa(process.execPath, [fileURLToPath(new URL("./process-exec-host.mjs", import.meta.url)), scenario], { timeout: 3000, reject: false });
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: scenario === "missing" ? "failed_to_start" : "completed" });
  });

  it("keeps UTF8 head/tail previews inside the byte cap, including split CJK characters", async () => {
    const result = await new ExecaProcessExecBackend().execute(request({
      argv: ["-e", "process.stdout.write('你'.repeat(30)); process.stderr.write(Buffer.from([255,255,255,255,255]))"],
      output: { maxStdoutBytes: 8, maxStderrBytes: 4, maxCaptureBytes: 128 },
    }));
    expect(result.status).toBe("completed");
    expect(result.stdout).toBe("你你");
    expect(result.stdout).not.toContain("�");
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(8);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(4);
    expect(result.capture?.stdout.byteLength).toBe(90);
    expect(result.capture?.complete.stdout).toBe(true);
  });

  it("does not stop at execa's default 100MB buffer limit and caps its own full capture", async () => {
    const result = await new ExecaProcessExecBackend().execute(request({
      argv: ["-e", "const chunk=Buffer.alloc(1024*1024,120); for(let i=0;i<105;i++)process.stdout.write(chunk)"],
      output: { maxStdoutBytes: 16, maxStderrBytes: 16, maxCaptureBytes: 1024 },
    }));
    expect(result).toMatchObject({ status: "completed", exitCode: 0, stdout: "x".repeat(16), truncated: { stdout: true }, capture: { complete: { stdout: false } } });
    expect(result.capture?.stdout.byteLength).toBe(1024);
  });

  it.skipIf(process.platform === "win32")("reaps tracked descendants that ignore TERM after the root exits", async () => {
    const childCode = "process.on('SIGTERM',()=>{}); console.log(process.pid); setInterval(()=>{},1000)";
    const rootCode = `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:['ignore','pipe','ignore']}); c.stdout.once('data',d=>{process.stdout.write(d,()=>process.exit(0))})`;
    const result = await new ExecaProcessExecBackend({ terminationGraceMs: 80 }).execute(request({ argv: ["-e", rootCode] }));
    const descendant = Number(result.stdout.trim());
    expect(descendant).toBeGreaterThan(0);
    try {
      expect(result).toMatchObject({ status: "completed", exitCode: 0 });
      expect(() => process.kill(descendant, 0)).toThrow();
    } finally {
      try { process.kill(descendant, "SIGKILL"); } catch { /* Already reaped. */ }
    }
  });
  it.skipIf(process.platform === "win32")("escalates timeout to KILL for both a TERM-ignoring root and descendant", async () => {
    const childCode = "process.on('SIGTERM',()=>{}); console.log(process.pid); setInterval(()=>{},1000)";
    // The descendant PID is printed synchronously from the root (c.pid) rather than
    // piped from the child after it boots: the child's Node startup races the 300 ms
    // timeout under whole-repo parallel load, leaving stdout empty and the PID unknown.
    const rootCode = `process.on('SIGTERM',()=>{}); const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:['ignore','pipe','ignore']}); console.log(c.pid); setInterval(()=>{},1000)`;
    const result = await new ExecaProcessExecBackend({ terminationGraceMs: 80 }).execute(request({ argv: ["-e", rootCode], timeoutMs: 300 }));
    const descendant = Number(result.stdout.trim());
    expect(descendant).toBeGreaterThan(0);
    try {
      expect(result).toMatchObject({ status: "cancelled", reason: "timeout", confirmed: true });
      expect(() => process.kill(descendant, 0)).toThrow();
    } finally {
      try { process.kill(descendant, "SIGKILL"); } catch { /* Already reaped. */ }
    }
  });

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
    }))).resolves.toMatchObject({
      status: "uncertain",
      reasonCode: process.platform === "win32" ? "timeout_process_tree_unconfirmed" : "descendant_process_survived",
    });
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
