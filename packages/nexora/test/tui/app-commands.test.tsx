import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";

import { COMPOSER_PLACEHOLDER_IDLE, TuiApp, type TuiSessionPort } from "../../src/tui/app.js";
import type { TuiCommandPickerItem, TuiSessionView } from "../../src/tui/session.js";
import { slashCommands, type SlashCommand } from "../../src/tui/slash-commands.js";
import { displayWidth } from "../../src/tui/status.js";

/** Ink throttles its output, so frames need a real timer flush, not a microtask. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

function view(overrides: Partial<TuiSessionView> = {}): TuiSessionView {
  return {
    threadId: "thread-commands-1",
    status: "idle",
    running: false,
    entries: [],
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
    ...overrides,
  };
}

function custom(name: string, description: string, extra: Partial<SlashCommand> = {}): SlashCommand {
  return { name: `/${name}`, description, takesArgument: false, source: "user", ...extra };
}

type Outcome = "sent" | "rejected" | "unknown";

/** Records what the composer asks of the session; the real behaviour is tested elsewhere. */
class CommandFake implements TuiSessionPort {
  #view: TuiSessionView = view();
  readonly #listeners = new Set<() => void>();
  readonly submissions: string[] = [];
  readonly runs: string[] = [];
  readonly notices: string[] = [];
  refreshes = 0;
  outcome: Outcome = "sent";
  commandItems: readonly TuiCommandPickerItem[] = [];

  constructor(public table: readonly SlashCommand[], private readonly helpLines: readonly string[] = ["Commands", "  /model  x"]) {}

  view(): TuiSessionView { return this.#view; }
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  submit(text: string): void { this.submissions.push(text); }
  interrupt(): void {}
  approve(): void {}
  deny(): void {}
  openPicker(): void {}
  movePicker(): boolean { return false; }
  closePicker(): void {}
  confirmPicker(): void {}
  close(): void {}
  slashCommands(): readonly SlashCommand[] { return this.table; }
  refreshCommands(): void { this.refreshes += 1; }
  runCommand(text: string): Outcome {
    this.runs.push(text);
    return this.outcome;
  }
  notify(message: string): void {
    this.notices.push(message);
    this.#set({ notice: { text: message, tone: "warning" } });
  }
  openHelp(): void { this.#set({ help: this.helpLines }); }
  closeHelp(): void { this.#set({ help: null }); }
  openCommandPicker(): boolean {
    this.#set({ commandPicker: { items: this.commandItems, index: 0 }, notice: null });
    return true;
  }
  moveCommandPicker(delta: number): boolean {
    const picker = this.#view.commandPicker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#set({ commandPicker: { items: picker.items, index } });
    return true;
  }
  closeCommandPicker(): void {
    if (!this.#view.commandPicker) return;
    this.#set({ commandPicker: null });
  }
  confirmCommandPicker(): string | null {
    const picker = this.#view.commandPicker;
    const item = picker?.items[picker.index];
    if (!item) return null;
    this.#set({ commandPicker: null, notice: null });
    return item.name;
  }
  #set(patch: Partial<TuiSessionView>): void {
    this.#view = { ...this.#view, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

const down = "\u001b[B";
const withBuiltins = (...commands: SlashCommand[]): readonly SlashCommand[] => [...slashCommands, ...commands];

describe("custom commands in the composer", () => {
  it("lists them under the built-ins with a source tag, the hint and the description", async () => {
    const session = new CommandFake(withBuiltins(
      custom("review", "Review the branch", { argumentHint: "[pr]", takesArgument: true }),
      custom("opsx-propose", "Propose a change", { source: "compat" }),
    ));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/");
    await flush();
    let frame = app.lastFrame() ?? "";
    expect(frame).toContain("> /model");
    // A generator placeholder never reaches the row: the catalog drops it, so nothing here shows it.
    expect(frame).not.toContain("command arguments");
    expect(frame).not.toContain("\u001b[");

    // Custom commands sit past the first window now that /paste-image,
    // /scroll-speed and /update joined the built-ins; scroll down to them.
    for (let index = 0; index < 12; index += 1) {
      app.stdin.write(down);
      await flush();
    }
    frame = app.lastFrame() ?? "";
    expect(frame).toMatch(/\/review \[pr\]\s+\[user\]\s+Review the branch/u);
    expect(frame).toMatch(/\/opsx-propose\s+\[codex\]\s+Propose a change/u);
    app.unmount();
  });

  it("filters custom commands by prefix as the user types, and by namespace", async () => {
    const session = new CommandFake(withBuiltins(custom("opsx:propose", "P"), custom("opsx:apply", "A"), custom("other", "O")));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/opsx:");
    await flush();
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain("/opsx:apply");
    expect(frame).toContain("/opsx:propose");
    expect(frame).not.toContain("/other");
    app.unmount();
  });

  it("keeps a long list to eight rows, says where you are and scrolls with the arrows", async () => {
    const many = Array.from({ length: 20 }, (_value, index) => custom(`c${String(index).padStart(2, "0")}`, `command ${index}`));
    const session = new CommandFake(withBuiltins(...many));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/");
    await flush();
    let frame = app.lastFrame() ?? "";
    expect(frame).toContain("1-8 of 33");
    expect(frame).toContain("> /model");
    expect(frame).not.toContain("/c19");
    const rowCount = (text: string): number => text.split("\n").filter((line) => /^[> ] \/\S/u.test(line)).length;
    expect(rowCount(frame)).toBe(8);

    // One key per frame, as a held key arrives; the handler reads the index of the last render.
    for (let index = 0; index < 16; index += 1) {
      app.stdin.write(down);
      await flush();
    }
    frame = app.lastFrame() ?? "";
    expect(rowCount(frame)).toBe(8);
    expect(frame).toMatch(/\d+-\d+ of 33/u);
    expect(frame).not.toContain("1-8 of 33");
    expect(frame).toContain("> /c03");
    expect(frame).not.toContain("> /model");
    app.unmount();
  });

  it("keeps every row inside the terminal width", async () => {
    const session = new CommandFake(withBuiltins(
      custom("a-rather-long-command-name", "说明文字很长很长很长很长很长很长", { argumentHint: "[参数]", takesArgument: true }),
    ));
    for (const columns of [30, 50, 80]) {
      const app = render(<TuiApp session={session} onExit={() => undefined} columns={columns} />);
      app.stdin.write("/");
      await flush();
      for (const line of (app.lastFrame() ?? "").split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(Math.max(columns, 80));
      app.unmount();
    }
  });

  it("completes with Tab, adding a space when the command takes an argument", async () => {
    const session = new CommandFake(withBuiltins(
      custom("review", "Review", { argumentHint: "[pr]", takesArgument: true }),
      custom("plain", "No arguments"),
    ));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/rev");
    await flush();
    app.stdin.write("\t");
    await flush();
    expect(app.lastFrame()).toContain("> /review ▌");
    app.stdin.write("\u007f\u007f\u007f\u007f\u007f\u007f\u007f\u007f");
    await flush();
    app.stdin.write("/pla");
    await flush();
    app.stdin.write("\t");
    await flush();
    expect(app.lastFrame()).toContain("> /plain▌");
    expect(session.runs).toEqual([]);
    app.unmount();
  });

  it("completes a half-typed name on Enter and runs a fully typed one", async () => {
    const session = new CommandFake(withBuiltins(custom("review", "Review", { takesArgument: true })));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/rev");
    await flush();
    app.stdin.write("\r");
    await flush();
    expect(session.runs).toEqual([]);
    expect(app.lastFrame()).toContain("> /review ▌");

    app.stdin.write("12\r");
    await flush();
    expect(session.runs).toEqual(["/review 12"]);
    // Sent: the composer is empty and the command, not the raw line, was handed over.
    expect(app.lastFrame()).toContain(COMPOSER_PLACEHOLDER_IDLE);
    expect(session.submissions).toEqual([]);
    app.unmount();
  });

  it("runs the exact name even when a longer command shares its prefix", async () => {
    const session = new CommandFake(withBuiltins(custom("review", "Short"), custom("review-pr", "Long")));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/review");
    await flush();
    expect(app.lastFrame()).toContain("> /review ");
    app.stdin.write("\r");
    await flush();
    expect(session.runs).toEqual(["/review"]);
    app.unmount();
  });

  it("keeps the input when the command could not run, so it can be corrected", async () => {
    const session = new CommandFake(withBuiltins(custom("greet", "Greet", { takesArgument: true })));
    session.outcome = "rejected";
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/greet \"oops\u001b");
    await flush();
    app.stdin.write("\r");
    await flush();
    expect(session.runs).toEqual(["/greet \"oops"]);
    expect(app.lastFrame()).toContain("> /greet \"oops▌");
    expect(session.submissions).toEqual([]);

    // A pasted line that arrives together with its Enter is kept whole too.
    app.stdin.write("\u007f".repeat(12));
    await flush();
    app.stdin.write("/greet \"bad\r");
    await flush();
    expect(session.runs.at(-1)).toBe("/greet \"bad");
    expect(app.lastFrame()).toContain("> /greet \"bad▌");
    app.unmount();
  });

  it("does not run a command that is not in the table, and never sends it", async () => {
    const session = new CommandFake(withBuiltins(custom("known", "K")));
    session.outcome = "unknown";
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/nosuch args\r");
    await flush();
    expect(session.submissions).toEqual([]);
    expect(app.lastFrame()).toContain("! Unknown command /nosuch");
    expect(app.lastFrame()).toContain("> /nosuch args▌");
    app.unmount();
  });

  it("rescans when a slash begins a line, and not for other text", async () => {
    const session = new CommandFake(withBuiltins());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    await flush();
    const before = session.refreshes;
    app.stdin.write("hello");
    await flush();
    expect(session.refreshes).toBe(before);
    app.stdin.write("\u007f\u007f\u007f\u007f\u007f");
    await flush();
    app.stdin.write("/");
    await flush();
    expect(session.refreshes).toBeGreaterThan(before);
    app.unmount();
  });

  it("opens /help, hides the candidates while it is open, and closes on Esc or Enter", async () => {
    const session = new CommandFake(withBuiltins(custom("review", "Review")), ["Commands", "  /model  switch", "", "Custom commands", "  /review  [user] Review"]);
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/help\r");
    await flush();
    let frame = app.lastFrame() ?? "";
    expect(frame).toContain("Custom commands");
    expect(frame).toContain("/review  [user] Review");
    expect(frame).toContain("Enter or Esc closes");
    expect(frame).toContain("help · Enter or Esc closes");
    expect(session.runs).toEqual([]);

    // The composer ignores typing while the panel owns the keyboard.
    app.stdin.write("x");
    await flush();
    expect(app.lastFrame()).not.toContain("> x");
    app.stdin.write("\u001b");
    await flush();
    frame = app.lastFrame() ?? "";
    expect(frame).not.toContain("Custom commands");

    app.stdin.write("/help\r");
    await flush();
    app.stdin.write("\r");
    await flush();
    expect(app.lastFrame()).not.toContain("Custom commands");
    app.unmount();
  });

  it("explains /help with arguments instead of opening it", async () => {
    const session = new CommandFake(withBuiltins());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/help me\r");
    await flush();
    expect(app.lastFrame()).toContain("! Usage: /help");
    expect(app.lastFrame()).not.toContain("Custom commands");
    app.unmount();
  });

  it("falls back to the built-in table when the session has no commands", async () => {
    const plain: TuiSessionPort = {
      view: () => view(),
      onChange: () => () => undefined,
      submit: () => undefined,
      interrupt: () => undefined,
      approve: () => undefined,
      deny: () => undefined,
      openPicker: () => undefined,
      movePicker: () => false,
      closePicker: () => undefined,
      confirmPicker: () => undefined,
      close: () => undefined,
    };
    const app = render(<TuiApp session={plain} onExit={() => undefined} />);
    app.stdin.write("/");
    await flush();
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain("> /model");
    expect(frame).toContain("/help");
    expect(frame).not.toContain("[user]");
    app.unmount();
  });
});

describe("the /commands picker", () => {
  const items: readonly TuiCommandPickerItem[] = [
    { name: "opsx-apply", description: "Implement tasks", source: "compat" },
    { name: "review", description: "Review the branch", source: "user", argumentHint: "[pr]" },
  ];

  it("opens from /commands, moves with j/k and inserts the confirmed command with a trailing space", async () => {
    const session = new CommandFake(withBuiltins(custom("opsx-apply", "Implement tasks", { source: "compat" })));
    session.commandItems = items;
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/commands\r");
    await flush();
    let frame = app.lastFrame() ?? "";
    expect(frame).toContain("commands · 2 available");
    expect(frame).toContain("> /opsx-apply  [codex]  Implement tasks");
    expect(frame).toContain("  /review [pr]  [user]  Review the branch");
    expect(frame).toContain("Enter insert · Esc cancel · j/k move");
    expect(frame).toContain("commands · Enter inserts");
    expect(session.runs).toEqual([]);

    app.stdin.write("j");
    await flush();
    expect(app.lastFrame()).toContain("> /review [pr]  [user]  Review the branch");
    app.stdin.write("k");
    await flush();
    expect(app.lastFrame()).toContain("> /opsx-apply  [codex]  Implement tasks");

    app.stdin.write("\r");
    await flush();
    frame = app.lastFrame() ?? "";
    expect(frame).not.toContain("commands · 2 available");
    expect(frame).toContain("> /opsx-apply ▌");
    expect(session.runs).toEqual([]);
    expect(session.submissions).toEqual([]);

    // The trailing space is part of the inserted draft, so typing arguments and
    // pressing Enter runs the existing custom-command expansion path.
    app.stdin.write("extra\r");
    await flush();
    expect(session.runs).toEqual(["/opsx-apply extra"]);
    expect(session.submissions).toEqual([]);
    app.unmount();
  });

  it("closes with Esc without changing the composer", async () => {
    const session = new CommandFake(withBuiltins());
    session.commandItems = items;
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/commands\r");
    await flush();
    expect(app.lastFrame()).toContain("commands · 2 available");
    app.stdin.write("\u001b");
    await flush();
    const frame = app.lastFrame() ?? "";
    expect(frame).not.toContain("commands · 2 available");
    expect(frame).toContain(COMPOSER_PLACEHOLDER_IDLE);
    expect(session.runs).toEqual([]);
    expect(session.submissions).toEqual([]);
    app.unmount();
  });

  it("shows the empty state when there are no custom commands", async () => {
    const session = new CommandFake(withBuiltins());
    session.commandItems = [];
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/commands\r");
    await flush();
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain("commands · 0 available");
    expect(frame).toContain("No custom commands found in ~/.nexora/commands or ~/.codex/prompts");
    expect(frame).toContain("Run 'nexora commands list' for diagnostics");
    expect(frame).toContain("Enter insert · Esc cancel · j/k move");
    app.unmount();
  });

  it("keeps the input and shows usage for /commands with arguments, without running it as a custom command", async () => {
    const session = new CommandFake(withBuiltins(custom("commands", "shadowed")));
    session.outcome = "unknown";
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/commands extra\r");
    await flush();
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain("! Usage: /commands");
    expect(frame).toContain("> /commands extra▌");
    expect(frame).not.toContain("commands · ");
    expect(frame).not.toContain("Unknown command /commands");
    expect(session.runs).toEqual([]);
    expect(session.submissions).toEqual([]);
    app.unmount();
  });

  it("keeps the list at eight rows and scrolls the window with the selection", async () => {
    const session = new CommandFake(withBuiltins());
    session.commandItems = Array.from({ length: 12 }, (_value, index) => ({
      name: `c${String(index).padStart(2, "0")}`,
      description: `command ${index}`,
      source: "user" as const,
    }));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/commands\r");
    await flush();
    let frame = app.lastFrame() ?? "";
    expect(frame).toContain("commands · 12 available");
    expect(frame).toContain("1-8 of 12");
    expect(frame).toContain("> /c00");
    expect(frame).not.toContain("/c08");

    for (let index = 0; index < 10; index += 1) {
      app.stdin.write("j");
      await flush();
    }
    frame = app.lastFrame() ?? "";
    expect(frame).toContain("5-12 of 12");
    expect(frame).toContain("> /c10");
    expect(frame).not.toContain("> /c00");
    app.unmount();
  });
});
