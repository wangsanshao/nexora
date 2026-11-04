import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentClient } from "../../src/application/client/agent-client.js";

// Loading the TUI is asynchronous; cancellation must remain owned until raw input is ready.
afterEach(() => { vi.doUnmock("../../src/tui/app.js"); vi.resetModules(); });

describe("TUI startup cancellation", () => {
  it("does not render when cancellation arrives while the runtime is loading", async () => {
    let loaded!: () => void;
    let release!: () => void;
    const loading = new Promise<void>((resolve) => { loaded = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const renderTui = vi.fn();
    vi.doMock("../../src/tui/app.js", async () => { loaded(); await pending; return { renderTui }; });
    const { runTui } = await import("../../src/tui/index.js");
    const controller = new AbortController();
    const onReady = vi.fn();
    const running = runTui({
      client: {} as AgentClient, projection: false, startupSignal: controller.signal, onReady,
      stdin: { isTTY: true } as NodeJS.ReadStream, stdout: { isTTY: true } as NodeJS.WriteStream,
      stderr: { write: vi.fn() } as unknown as NodeJS.WriteStream,
    });
    await loading;
    controller.abort();
    release();
    expect(await running).toBe(130);
    expect(renderTui).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
  });
});
