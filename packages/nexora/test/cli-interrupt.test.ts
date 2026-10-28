import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { CliInterruptCoordinator, CliInterruptedError } from "../src/cli/interrupt-coordinator.js";
import { runCli } from "../src/cli/run-cli.js";
import { commandId, correlationId, turnId } from "../src/domain/model.js";

const request = { commandId: commandId("interrupt"), correlationId: correlationId("correlation"), turnId: turnId("turn-1"), reason: "user" as const };

function createStderr() {
  let text = "";
  return { write(value: string) { text += value; }, text: () => text };
}

describe("CLI interrupt lifecycle", () => {
  it("requests shutdown on the second signal without waiting for interrupt acknowledgement", async () => {
    const signals = new EventEmitter();
    const stderr = createStderr();
    const target = { interruptTurn: vi.fn(() => new Promise<void>(() => undefined)), stop: vi.fn(async () => undefined), abort: vi.fn() };
    const coordinator = new CliInterruptCoordinator(signals, stderr);
    coordinator.attach(target, request);
    coordinator.markRunning();
    signals.emit("SIGINT");
    expect(target.interruptTurn).toHaveBeenCalledExactlyOnceWith(request);
    expect(target.stop).not.toHaveBeenCalled();
    signals.emit("SIGINT");
    signals.emit("SIGINT");
    await coordinator.stop();
    expect(target.stop).toHaveBeenCalledTimes(1);
    expect(stderr.text()).toContain("Shutdown requested");
    coordinator.dispose();
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });

  it("prevents new setup work after an early interrupt", async () => {
    let stdout = "";
    const stderr = createStderr();
    const off = vi.fn();
    const signals = { on(_event: "SIGINT", listener: () => void) { listener(); }, off };
    expect(await runCli(["exec", "--fake", "hello"], { stdout: { write: (text) => { stdout += text; } }, stderr }, "0.0.0", { signals })).toBe(130);
    expect(stdout).toBe("");
    expect(off).toHaveBeenCalledTimes(1);
  });

  it("reports an unconfirmed cleanup deadline rather than a clean shutdown", async () => {
    vi.useFakeTimers();
    const target = { interruptTurn: vi.fn(async () => undefined), stop: vi.fn(() => new Promise<void>(() => undefined)), abort: vi.fn() };
    const coordinator = new CliInterruptCoordinator(new EventEmitter(), createStderr(), 10);
    try {
      coordinator.attach(target, request);
      const completion = coordinator.stop().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10);
      expect(await completion).toBeInstanceOf(Error);
      expect(target.abort).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { coordinator.dispose(); vi.useRealTimers(); }
  });

  it("removes the signal listener on normal cleanup and does not stop twice", async () => {
    const signals = new EventEmitter();
    const target = { interruptTurn: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), abort: vi.fn() };
    const coordinator = new CliInterruptCoordinator(signals, createStderr());
    coordinator.attach(target, request);
    await coordinator.stop();
    await coordinator.stop();
    coordinator.dispose();
    signals.emit("SIGINT");
    expect(target.stop).toHaveBeenCalledTimes(1);
    expect(target.interruptTurn).not.toHaveBeenCalled();
  });

  it("marks cancellation before an actor is attached", () => {
    const signals = new EventEmitter();
    const coordinator = new CliInterruptCoordinator(signals, createStderr());
    try {
      signals.emit("SIGINT");
      expect(() => coordinator.throwIfInterrupted()).toThrow(CliInterruptedError);
    } finally { coordinator.dispose(); }
  });
});
