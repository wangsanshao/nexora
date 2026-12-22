import { Console } from "node:console";
import { existsSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { TuiSessionView } from "../../src/tui/session.js";
import { FakeStdin, FakeStdout, stripAnsi, waitForFrame } from "./render-harness.js";

const bundleUrl = new URL("../../dist/tui/app.js", import.meta.url);
const bundleBuilt = existsSync(bundleUrl);

function view(): TuiSessionView {
  return {
    threadId: "thread-bundle-1",
    status: "idle",
    running: false,
    entries: [{ id: "agent-1", kind: "agent", title: "agent", text: "来自打包运行时" }],
    notice: null,
    approval: null,
    picker: null,
    modelPicker: null,
    model: { provider: "scripted", id: "scripted-chat" },
    projection: true,
    durabilityVerified: false,
    durabilityTier: "none",
    usage: { modelName: "scripted-chat", estimatedTokens: null, availableTokens: null, compactAtRatio: null, compaction: null, exact: null },
    attachments: [],
    help: null,
    mcpPanel: null,
    mcpLogin: null,
    skillPicker: null,
    commandPicker: null,
    rulePanel: null,
    permissionsPicker: null,
    toolFocus: { active: false, id: null },
    skippedTools: [],
    scrollOffset: 0,
    scrollSpeed: 3,
    bypass: false,
  };
}

describe("TUI runtime bundle", () => {
  it.skipIf(!bundleBuilt)("renders with the vendored ink/react runtime", async () => {
    const bundle = (await import("../../dist/tui/app.js")) as unknown as {
      renderTui(options: {
        session: unknown;
        stdin: NodeJS.ReadStream;
        stdout: NodeJS.WriteStream;
        stderr: NodeJS.WriteStream;
        interactive?: boolean;
      }): Promise<number>;
    };
    const stdout = new FakeStdout(80);
    const stdin = new FakeStdin();
    const stderr = new FakeStdout(80);
    const session = {
      view,
      onChange: () => () => undefined,
      submit: async () => undefined,
      interrupt: async () => undefined,
      approve: () => undefined,
      deny: () => undefined,
      openPicker: async () => undefined,
      movePicker: () => false,
      closePicker: () => undefined,
      confirmPicker: () => false,
      close: async () => undefined,
    };

    // Vitest replaces the global console with an object that lacks the
    // `Console` constructor ink's patch-console uses; real CLIs always have it.
    const consoleWithConstructor = console as unknown as { Console?: typeof Console };
    const originalConsole = consoleWithConstructor.Console;
    consoleWithConstructor.Console = Console;
    try {
      const running = bundle.renderTui({
        session,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        // Ink suppresses frames whenever CI is set, regardless of the fake TTY.
        interactive: true,
      });
      await waitForFrame(() => stdout.frames.some((frame) => frame.includes("nexora")), 10_000);

      const frame = stripAnsi(stdout.frames.find((candidate) => candidate.includes("nexora")) ?? "");
      expect(frame).toContain("nexora · thread-bundle-1");
      expect(frame).toContain("来自打包运行时");
      expect(frame).toContain("─".repeat(79));

      // Two Ctrl+C presses: idle -> exit 130 (ADR-0019 semantics).
      stdin.feed("\u0003");
      stdin.feed("\u0003");
      await expect(running).resolves.toBe(130);
    } finally {
      if (originalConsole === undefined) delete consoleWithConstructor.Console;
      else consoleWithConstructor.Console = originalConsole;
    }
  }, 30_000);
});
