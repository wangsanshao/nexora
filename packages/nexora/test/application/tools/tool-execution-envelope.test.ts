import { describe, expect, it } from "vitest";

import {
  DEFAULT_TOOL_OUTPUT_LIMITS,
  ToolExecutionCancelledError,
  ToolExecutionUncertainError,
  executeToolWithEnvelope,
} from "../../../src/application/tools/tool-execution-envelope.js";

const smallLimits = Object.freeze({
  maxDepth: 2,
  maxArrayItems: 2,
  maxObjectEntries: 2,
  maxStringBytes: 8,
  maxNodes: 8,
  maxTotalBytes: 64,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe("executeToolWithEnvelope", () => {
  it("returns ok for valid JSON output", async () => {
    await expect(
      executeToolWithEnvelope({
        input: { path: "a.txt" },
        signal: new AbortController().signal,
        async execute(input) {
          return { input };
        },
      }),
    ).resolves.toEqual({ status: "ok", output: { input: { path: "a.txt" } } });
  });

  it("turns handler failure into error output", async () => {
    await expect(
      executeToolWithEnvelope({
        input: {},
        signal: new AbortController().signal,
        async execute() {
          throw new Error("boom");
        },
      }),
    ).resolves.toMatchObject({ status: "error", output: { error: { code: "tool_failed", message: "boom" } } });
  });

  it("maps explicit cancelled errors to cancelled output", async () => {
    await expect(
      executeToolWithEnvelope({
        input: {},
        signal: new AbortController().signal,
        async execute() {
          throw new ToolExecutionCancelledError({ reason: "cancelled", status: "cancelled" });
        },
      }),
    ).resolves.toEqual({ status: "cancelled", output: { reason: "cancelled", status: "cancelled" } });
  });

  it("maps explicit uncertain errors to uncertain output", async () => {
    await expect(
      executeToolWithEnvelope({
        input: {},
        signal: new AbortController().signal,
        async execute() {
          throw new ToolExecutionUncertainError("process_tree_probe_unknown", { reasonCode: "process_tree_probe_unknown" });
        },
      }),
    ).resolves.toEqual({ status: "uncertain", output: { reasonCode: "process_tree_probe_unknown" } });
  });

  it("rejects invalid and over-limit JSON outputs", async () => {
    await expect(
      executeToolWithEnvelope({ input: {}, signal: new AbortController().signal, async execute() { return undefined as never; } }),
    ).resolves.toMatchObject({ status: "error", output: { error: { code: "tool_output_invalid" } } });
    await expect(
      executeToolWithEnvelope({ input: {}, signal: new AbortController().signal, async execute() { return { value: Number.NaN } as never; } }),
    ).resolves.toMatchObject({ status: "error", output: { error: { code: "tool_output_invalid" } } });
    await expect(
      executeToolWithEnvelope({ input: {}, signal: new AbortController().signal, async execute() { return BigInt(1) as never; } }),
    ).resolves.toMatchObject({ status: "error", output: { error: { code: "tool_output_invalid" } } });

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(
      executeToolWithEnvelope({ input: {}, signal: new AbortController().signal, async execute() { return circular as never; } }),
    ).resolves.toMatchObject({ status: "error", output: { error: { code: "tool_output_invalid" } } });

    await expect(
      executeToolWithEnvelope({
        input: {},
        signal: new AbortController().signal,
        outputLimits: smallLimits,
        async execute() { return { text: "this string is too long" }; },
      }),
    ).resolves.toMatchObject({ status: "error", output: { error: { code: "tool_output_exceeded" } } });
  });

  it("returns timeout error when a handler cooperatively stops", async () => {
    const result = await executeToolWithEnvelope({
      input: {},
      signal: new AbortController().signal,
      timeoutMs: 1,
      async execute(_input, { signal }) {
        return new Promise((resolve) => {
          if (signal.aborted) {
            resolve({ stopped: true });
            return;
          }
          signal.addEventListener("abort", () => resolve({ stopped: true }), { once: true });
        });
      },
    });

    expect(result).toMatchObject({ status: "error", output: { error: { code: "tool_timeout" } } });
  });

  it("returns uncertain when timeout or abort cannot confirm handler stop", async () => {
    await expect(
      executeToolWithEnvelope({
        input: {},
        signal: new AbortController().signal,
        timeoutMs: 1,
        async execute() {
          return new Promise(() => undefined);
        },
      }),
    ).resolves.toMatchObject({ status: "uncertain", output: { error: { code: "tool_timeout_uncertain" } } });

    const controller = new AbortController();
    const running = executeToolWithEnvelope({
      input: {},
      signal: controller.signal,
      async execute() {
        return new Promise(() => undefined);
      },
    });
    controller.abort();
    await expect(running).resolves.toMatchObject({ status: "uncertain", output: { error: { code: "tool_cancelled_uncertain" } } });
  });

  it("returns cancelled when parent abort is confirmed", async () => {
    const controller = new AbortController();
    const running = executeToolWithEnvelope({
      input: {},
      signal: controller.signal,
      async execute(_input, { signal }) {
        return new Promise((resolve) => {
          if (signal.aborted) {
            resolve({ stopped: true });
            return;
          }
          signal.addEventListener("abort", () => resolve({ stopped: true }), { once: true });
        });
      },
    });
    controller.abort();

    await expect(running).resolves.toEqual({ status: "cancelled", output: { error: { code: "cancelled" } } });
  });

  it("cleans up late rejections after uncertain result", async () => {
    const late = deferred<never>();
    const result = await executeToolWithEnvelope({
      input: {},
      signal: new AbortController().signal,
      timeoutMs: 1,
      async execute() {
        return late.promise;
      },
    });

    expect(result.status).toBe("uncertain");
    late.reject(new Error("late failure"));
    await Promise.resolve();
  });

  it("uses default output limits when none are supplied", async () => {
    await expect(
      executeToolWithEnvelope({
        input: {},
        signal: new AbortController().signal,
        async execute() {
          return { text: "x".repeat(DEFAULT_TOOL_OUTPUT_LIMITS.maxStringBytes + 1) };
        },
      }),
    ).resolves.toMatchObject({ status: "error", output: { error: { code: "tool_output_exceeded" } } });
  });
});
