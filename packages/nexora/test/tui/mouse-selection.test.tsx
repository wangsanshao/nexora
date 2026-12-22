import { describe, expect, it } from "vitest";

import { FakeStdin, FakeStdout, stripAnsi } from "./render-harness.js";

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

function mountHighlightApp() {
  let view = {
    threadId: "thread-mouse-highlight",
    status: "idle",
    running: false,
    entries: [{ id: "a", kind: "agent", title: "agent", text: "hello world" }],
    notice: null as { readonly text: string; readonly tone: string } | null,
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
    commandPicker: null,
    rulePanel: null,
    permissionsPicker: null,
    toolFocus: { active: false, id: null },
    skippedTools: [],
    scrollOffset: 0,
    scrollSpeed: 3,
    bypass: false,
  };
  const listeners = new Set<() => void>();
  const emit = (): void => {
    for (const listener of listeners) listener();
  };
  const copied: string[] = [];
  const session = {
    view: () => view,
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    submit: () => undefined,
    interrupt: () => undefined,
    approve: () => undefined,
    deny: () => undefined,
    openPicker: () => undefined,
    movePicker: () => false,
    closePicker: () => undefined,
    confirmPicker: () => false,
    close: () => undefined,
    copyText: async (text: string) => {
      copied.push(text);
      view = { ...view, notice: { text: "Copied to clipboard", tone: "success" } };
      emit();
      return { status: "ok" };
    },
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
  return { instance, stdin, stdout, copied };
}

describe("TuiApp mouse drag selection highlight", () => {
  it("renders the selected range with inverse video while dragging", async () => {
    const { instance, stdin, stdout } = mountHighlightApp();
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

  it("keeps the inverse highlight after release and after right-click copy", async () => {
    const { instance, stdin, stdout, copied } = mountHighlightApp();
    try {
      await instance.waitUntilRenderFlush();
      await flush();

      stdin.feed("\u001b[<0;3;3M");
      stdin.feed("\u001b[<32;7;3M");
      const beforeRelease = stdout.frames.length;
      stdin.feed("\u001b[<0;7;3m");
      await flush();
      expect(copied).toEqual([]);
      expect(stdout.frames.slice(beforeRelease).join("")).toContain("\u001b[7m");

      const beforeCopy = stdout.frames.length;
      stdin.feed("\u001b[<2;10;10M");
      await flush();
      expect(copied).toEqual(["hello"]);
      expect(stdout.frames.slice(beforeCopy).join("")).toContain("\u001b[7m");
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    }
  });

  it("renders composer selection segments with inverse video and keeps the `> ` prefix", async () => {
    const { instance, stdin, stdout } = mountHighlightApp();
    try {
      await instance.waitUntilRenderFlush();
      await flush();

      stdin.feed("hello");
      await flush();
      stdin.feed("\u001b[1;2D"); // Shift+Left selects "o"
      await flush();

      const raw = stdout.frames.join("");
      expect(raw).toContain("\u001b[7m");
      const visible = stripAnsi(stdout.frames.join(""));
      expect(visible).toContain("> hello");
      // The `> ` prefix is never part of the inverse run.
      expect(raw).not.toContain("\u001b[7m> ");
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    }
  });
});
