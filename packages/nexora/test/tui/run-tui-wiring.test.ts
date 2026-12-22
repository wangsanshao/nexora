import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentClient } from "../../src/application/client/agent-client.js";

afterEach(() => {
  vi.doUnmock("../../src/tui/app.js");
  vi.doUnmock("../../src/tui/session.js");
  vi.resetModules();
});

interface CapturedSessionOptions {
  readonly persistModel?: (selection: { provider: string; id: string }) => { ok: true } | { ok: false; code: string };
}

describe("runTui wiring", () => {
  it("forwards persistModel to the TuiSession constructor", async () => {
    const captured: CapturedSessionOptions[] = [];
    vi.doMock("../../src/tui/session.js", () => ({
      TuiSession: class {
        constructor(_client: unknown, options: CapturedSessionOptions) { captured.push(options); }
        async checkForUpdate(): Promise<void> {}
        async close(): Promise<void> {}
      },
    }));
    vi.doMock("../../src/tui/app.js", () => ({ renderTui: async () => 0 }));
    const { runTui } = await import("../../src/tui/index.js");
    const persistModel = vi.fn(() => ({ ok: true as const }));
    const code = await runTui({
      client: {} as AgentClient,
      projection: false,
      persistModel,
      stdin: { isTTY: true } as unknown as NodeJS.ReadStream,
      stdout: { isTTY: true } as unknown as NodeJS.WriteStream,
      stderr: { write: vi.fn() } as unknown as NodeJS.WriteStream,
    });
    expect(code).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.persistModel).toBe(persistModel);
  });

  it("leaves persistModel unset when none is supplied", async () => {
    const captured: CapturedSessionOptions[] = [];
    vi.doMock("../../src/tui/session.js", () => ({
      TuiSession: class {
        constructor(_client: unknown, options: CapturedSessionOptions) { captured.push(options); }
        async checkForUpdate(): Promise<void> {}
        async close(): Promise<void> {}
      },
    }));
    vi.doMock("../../src/tui/app.js", () => ({ renderTui: async () => 0 }));
    const { runTui } = await import("../../src/tui/index.js");
    const code = await runTui({
      client: {} as AgentClient,
      projection: false,
      stdin: { isTTY: true } as unknown as NodeJS.ReadStream,
      stdout: { isTTY: true } as unknown as NodeJS.WriteStream,
      stderr: { write: vi.fn() } as unknown as NodeJS.WriteStream,
    });
    expect(code).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.persistModel).toBeUndefined();
  });
});
