import { describe, expect, it } from "vitest";

import { FakeStdin, FakeStdout } from "./render-harness.js";

// Vitest forces FORCE_COLOR=0 for deterministic frames, which also disables
// chalk's inverse SGR. Load Ink and the app after opting into colour so the
// selection highlight can be asserted on the real frame bytes.
const previousForceColor = process.env.FORCE_COLOR;
const previousNoColor = process.env.NO_COLOR;
process.env.FORCE_COLOR = "1";
delete process.env.NO_COLOR;
const { render: renderInk } = await import("ink");
const { TuiApp } = await import("../../src/tui/app.js");
process.env.FORCE_COLOR = previousForceColor;
if (previousNoColor === undefined) delete process.env.NO_COLOR;
else process.env.NO_COLOR = previousNoColor;

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

describe("TuiApp mouse drag selection highlight", () => {
  it("renders the selected range with inverse video while dragging", async () => {
    const view = {
      threadId: "thread-mouse-highlight",
      status: "idle",
      running: false,
      entries: [{ id: "a", kind: "agent", title: "agent", text: "hello world" }],
      notice: null,
      approval: null,
      picker: null,
      modelPicker: null,
      model: { provider: "scripted", id: "scripted-chat" },
      projection: true,
      durabilityVerified: false,
      durabilityTier: "none",
      usage: {
        modelName: "scripted-chat",
        estimatedTokens: null,
        availableTokens: null,
        compactAtRatio: null,
        compaction: null,
        exact: null,
      },
      attachments: [],
      help: null,
      mcpPanel: null,
      mcpLogin: null,
      skillPicker: null,
      rulePanel: null,
      permissionsPicker: null,
      toolFocus: { active: false, id: null },
      skippedTools: [],
      scrollOffset: 0,
      scrollSpeed: 3,
      bypass: false,
    };
    const session = {
      view: () => view,
      onChange: () => () => undefined,
      submit: () => undefined,
      interrupt: () => undefined,
      approve: () => undefined,
      deny: () => undefined,
      openPicker: () => undefined,
      movePicker: () => false,
      closePicker: () => undefined,
      confirmPicker: () => false,
      close: () => undefined,
    };
    const stdout = new FakeStdout(80);
    const stdin = new FakeStdin();
    const stderr = new FakeStdout(80);
    const instance = renderInk(
      <TuiApp session={session as never} onExit={() => undefined} />,
      {
        exitOnCtrlC: false,
        interactive: true,
        patchConsole: false,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
      },
    );
    try {
      await instance.waitUntilRenderFlush();
      await flush();

      stdin.feed("\u001b[<0;3;3M");
      stdin.feed("\u001b[<32;7;3M");
      await flush();

      const raw = stdout.frames.join("");
      expect(raw).toContain("\u001b[7m");
      expect(raw).toContain("hello");
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    }
  });
});
