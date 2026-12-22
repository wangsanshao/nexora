import { describe, expect, it } from "vitest";
import { getEventListeners } from "node:events";
import { render } from "ink-testing-library";
import { render as renderInk } from "ink";

import {
  COMPOSER_PLACEHOLDER_IDLE,
  COMPOSER_PLACEHOLDER_RUNNING,
  renderTui,
  TuiApp,
  wrappedLineCount,
  type TuiSessionPort,
} from "../../src/tui/app.js";
import { CURSOR_BLINK_HALF_PERIOD_MS, CURSOR_BLOCK } from "../../src/tui/composer.js";
import type { TuiSessionView, TuiPermissionTier, TuiRuleSummary, TuiSkillSummary } from "../../src/tui/session.js";
import type { TuiMcpServerSummary } from "../../src/tui/mcp-panel.js";
import type { TuiApprovalRequest } from "../../src/tui/approval-controller.js";
import type { TuiThreadSummary } from "../../src/tui/catalog.js";
import type { TuiEntry } from "../../src/tui/transcript.js";
import { displayWidth } from "../../src/tui/status.js";
import { threadId } from "../../src/domain/model.js";
import type { TuiFrameMetrics, TuiRenderDiagnostics } from "../../src/tui/render-diagnostics.js";
import { FakeStdin, FakeStdout, stripAnsi, waitForFrame } from "./render-harness.js";

/** Ink throttles its output, so frames need a real timer flush, not a microtask. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

const permissionTiers: readonly TuiPermissionTier[] = [
  { id: "interactive", label: "Ask for approval", description: "risky tools queue for confirmation", bypass: false },
  { id: "bypass", label: "Bypass approvals", description: "auto-approve every approval request", bypass: true },
];

function baseUsage(overrides: Partial<TuiSessionView["usage"]> = {}): TuiSessionView["usage"] {
  return {
    modelName: "scripted-chat",
    estimatedTokens: null,
    availableTokens: null,
    compactAtRatio: null,
    compaction: null,
    exact: null,
    ...overrides,
  };
}

function baseView(overrides: Partial<TuiSessionView> = {}): TuiSessionView {
  return {
    threadId: "thread-tui-1",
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
    usage: baseUsage(),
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

function renderTerminal(view: TuiSessionView, columns: number, statusLine?: readonly string[], welcome?: import("../../src/tui/app.js").TuiWelcome) {
  const session = new FakeSession(view);
  const stdout = new FakeStdout(columns);
  const stdin = new FakeStdin();
  const stderr = new FakeStdout(columns);
  const instance = renderInk(
    <TuiApp session={session} onExit={() => undefined} statusLine={statusLine as never} {...(welcome === undefined ? {} : { welcome })} />,
    {
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive: true,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
    },
  );
  return { instance, session, stdout, stdin };
}

class FakeSession implements TuiSessionPort {
  #view: TuiSessionView;
  readonly #listeners = new Set<() => void>();
  readonly submissions: string[] = [];
  readonly decisions: string[] = [];
  readonly browseActions: string[] = [];
  readonly picked: string[] = [];
  readonly threadItems: TuiThreadSummary[] = [
    { threadId: threadId("thread-a"), lifecycle: "active", updatedAtMs: Date.UTC(2026, 9, 30, 10, 15), activeTurnId: null },
    { threadId: threadId("thread-b"), lifecycle: "archived", updatedAtMs: Date.UTC(2026, 9, 29, 8, 5), activeTurnId: null },
  ];
  interrupts = 0;
  closed = false;
  bypassToggles = 0;
  updateRuns = 0;
  readonly attached: string[] = [];
  attachFailure: string | null = null;
  readonly pastedImages: string[] = [];
  readonly copied: string[] = [];
  #clipboardCount = 0;
  readonly modelCommands: string[] = [];
  readonly logins: string[] = [];
  mcpServers: readonly TuiMcpServerSummary[] = [];
  skills: readonly TuiSkillSummary[] = [];
  rules: readonly TuiRuleSummary[] = [];
  readonly historyEntries: string[] = [];
  #historyCursor: number | null = null;
  #historyDraft = "";

  inputHistoryEntries(): readonly string[] {
    return [...this.historyEntries];
  }

  historyPrevious(draft: string): string | null {
    if (this.historyEntries.length === 0) return null;
    if (this.#historyCursor === null) {
      this.#historyDraft = draft;
      this.#historyCursor = this.historyEntries.length - 1;
    } else if (this.#historyCursor > 0) {
      this.#historyCursor -= 1;
    }
    return this.historyEntries[this.#historyCursor] ?? null;
  }

  historyNext(): string | null {
    if (this.#historyCursor === null) return null;
    if (this.#historyCursor >= this.historyEntries.length - 1) {
      const draft = this.#historyDraft;
      this.#historyCursor = null;
      this.#historyDraft = "";
      return draft;
    }
    this.#historyCursor += 1;
    return this.historyEntries[this.#historyCursor] ?? null;
  }

  resetHistoryNavigation(): void {
    this.#historyCursor = null;
    this.#historyDraft = "";
  }

  openMcpPanel(): void {
    this.#view = { ...this.#view, mcpPanel: this.mcpServers };
    this.#notify();
  }

  closeMcpPanel(): void {
    this.#view = { ...this.#view, mcpPanel: null };
    this.#notify();
  }

  openSkillPicker(): boolean {
    this.#view = { ...this.#view, skillPicker: { items: this.skills, index: 0 } };
    this.#notify();
    return true;
  }

  moveSkillPicker(delta: number): boolean {
    const picker = this.#view.skillPicker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#view = { ...this.#view, skillPicker: { items: picker.items, index } };
    this.#notify();
    return true;
  }

  closeSkillPicker(): void {
    this.#view = { ...this.#view, skillPicker: null };
    this.#notify();
  }

  confirmSkillPicker(): string | null {
    const picker = this.#view.skillPicker;
    const item = picker?.items[picker.index];
    if (!item) return null;
    this.#view = { ...this.#view, skillPicker: null };
    this.#notify();
    return item.name;
  }

  openRulePanel(): void {
    this.#view = { ...this.#view, rulePanel: this.rules };
    this.#notify();
  }

  closeRulePanel(): void {
    this.#view = { ...this.#view, rulePanel: null };
    this.#notify();
  }

  openPermissionsPicker(): boolean {
    const index = this.#view.bypass ? 1 : 0;
    this.#view = { ...this.#view, permissionsPicker: { items: permissionTiers, index } };
    this.#notify();
    return true;
  }

  movePermissionsPicker(delta: number): boolean {
    const picker = this.#view.permissionsPicker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#view = { ...this.#view, permissionsPicker: { items: picker.items, index } };
    this.#notify();
    return true;
  }

  closePermissionsPicker(): void {
    this.#view = { ...this.#view, permissionsPicker: null };
    this.#notify();
  }

  confirmPermissionsPicker(): boolean {
    const picker = this.#view.permissionsPicker;
    const item = picker?.items[picker.index];
    if (!item) return false;
    const bypass = item.bypass;
    this.#view = {
      ...this.#view,
      permissionsPicker: null,
      bypass,
      notice: bypass
        ? { text: "bypass ON — approvals auto-approved", tone: "danger" }
        : { text: "bypass OFF — approvals require confirmation", tone: "muted" },
    };
    this.#notify();
    return true;
  }

  toggleToolFocus(): boolean {
    const view = this.#view;
    if (view.toolFocus.active) {
      this.closeToolFocus();
      return false;
    }
    const first = view.entries[0];
    if (first === undefined) return false;
    this.#view = { ...view, toolFocus: { active: true, id: first.id } };
    this.#notify();
    return true;
  }

  moveToolFocus(delta: number): boolean {
    const view = this.#view;
    if (!view.toolFocus.active) return false;
    const ids = view.entries.map((entry) => entry.id);
    if (ids.length === 0) return false;
    const current = ids.indexOf(view.toolFocus.id ?? "");
    const base = current < 0 ? 0 : current;
    const next = (((base + delta) % ids.length) + ids.length) % ids.length;
    this.#view = { ...view, toolFocus: { active: true, id: ids[next]! } };
    this.#notify();
    return true;
  }

  toggleFocusedTool(): boolean {
    const view = this.#view;
    if (!view.toolFocus.active || view.toolFocus.id === null) return false;
    const id = view.toolFocus.id;
    const entry = view.entries.find((candidate) => candidate.id === id);
    if (entry?.kind !== "tool_call") return false;
    this.#view = {
      ...view,
      entries: view.entries.map((entry) => (entry.id === id ? { ...entry, expanded: entry.expanded !== true } : entry)),
    };
    this.#notify();
    return true;
  }

  closeToolFocus(): void {
    this.#view = { ...this.#view, toolFocus: { active: false, id: null } };
    this.#notify();
  }

  copyFocusedEntry(): boolean {
    this.browseActions.push("copy-entry");
    return true;
  }

  copyConversation(): boolean {
    this.browseActions.push("copy-all");
    return true;
  }

  openFocusedEntryLink(): boolean {
    this.browseActions.push("open-link");
    return true;
  }

  copyFocusedEntryLink(): boolean {
    this.browseActions.push("copy-link");
    return true;
  }

  applyModelCommand(text: string): boolean {
    // Deliberately a prefix test: the app must route by exact first word on its own.
    if (!text.startsWith("/model")) return false;
    this.modelCommands.push(text);
    return true;
  }

  notify(message: string): void {
    this.#view = { ...this.#view, notice: { text: message, tone: "warning" } };
    this.#notify();
  }

  runUpdate(): void {
    this.updateRuns += 1;
    this.#view = {
      ...this.#view,
      notice: { text: "Updated to 9.9.9 — restart nexora to use it", tone: "success" },
      updateAvailable: null,
    };
    this.#notify();
  }

  setUpdateAvailable(update: NonNullable<TuiSessionView["updateAvailable"]> | null): void {
    this.#view = { ...this.#view, updateAvailable: update };
    this.#notify();
  }

  constructor(view: TuiSessionView) {
    this.#view = view;
  }

  view(): TuiSessionView {
    return this.#view;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  submit(text: string): void {
    this.submissions.push(text);
    const entry: TuiEntry = { id: `user-${this.submissions.length}`, kind: "user", title: "user", text };
    this.#view = {
      ...this.#view,
      running: true,
      status: "sampling",
      entries: [...this.#view.entries, entry],
    };
    this.#notify();
  }

  interrupt(): void {
    this.interrupts += 1;
    this.#view = { ...this.#view, running: false, status: "interrupted", notice: { text: "Interrupt requested", tone: "muted" } };
    this.#notify();
  }

  approve(): void {
    this.decisions.push("approved");
    this.#view = { ...this.#view, approval: null };
    this.#notify();
  }

  deny(): void {
    this.decisions.push("denied");
    this.#view = { ...this.#view, approval: null };
    this.#notify();
  }

  toggleBypass(): boolean {
    this.bypassToggles += 1;
    const next = !this.#view.bypass;
    this.#view = {
      ...this.#view,
      bypass: next,
      notice: next
        ? { text: "bypass ON — approvals auto-approved", tone: "danger" }
        : { text: "bypass OFF — approvals require confirmation", tone: "muted" },
    };
    this.#notify();
    return next;
  }

  openPicker(): void {
    this.#view = { ...this.#view, picker: { items: this.threadItems, index: 0 } };
    this.#notify();
  }

  movePicker(delta: number): boolean {
    const picker = this.#view.picker;
    if (!picker) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#view = { ...this.#view, picker: { items: picker.items, index } };
    this.#notify();
    return true;
  }

  closePicker(): void {
    this.#view = { ...this.#view, picker: null };
    this.#notify();
  }

  confirmPicker(): void {
    const picker = this.#view.picker;
    const item = picker?.items[picker.index];
    if (!item) return;
    this.picked.push(item.threadId);
    this.#view = { ...this.#view, picker: null };
    this.#notify();
  }

  requestApproval(request: TuiApprovalRequest): void {
    this.#view = { ...this.#view, approval: request };
    this.#notify();
  }

  attachImages(paths: readonly string[]): void {
    if (this.attachFailure !== null) {
      this.#view = { ...this.#view, notice: { text: this.attachFailure, tone: "danger" } };
      this.#notify();
      return;
    }
    this.attached.push(...paths);
    this.#view = {
      ...this.#view,
      attachments: this.attached.map((file) => file.split("/").at(-1) ?? file),
    };
    this.#notify();
  }

  detachImages(): void {
    this.attached.length = 0;
    this.#clipboardCount = 0;
    this.#view = { ...this.#view, attachments: [] };
    this.#notify();
  }

  pasteImage(): string | null {
    if (this.#view.attachments.length >= 4) {
      this.#view = { ...this.#view, notice: { text: "At most 4 images per Turn", tone: "warning" } };
      this.#notify();
      return null;
    }
    this.pastedImages.push("clipboard");
    this.#clipboardCount += 1;
    const placeholder = `[Image #${this.#clipboardCount}]`;
    this.#view = { ...this.#view, attachments: [...this.#view.attachments, placeholder] };
    this.#notify();
    return placeholder;
  }

  syncImagePlaceholders(active: readonly number[]): ReadonlyMap<number, number> {
    const placeholders = this.#view.attachments.filter((name) => /^\[Image #\d+\]$/u.test(name));
    if (placeholders.length === 0) return new Map();
    const keep = new Set(active);
    const kept: { readonly old: number; readonly name: string }[] = [];
    placeholders.forEach((name, index) => {
      const old = index + 1;
      if (keep.has(old)) kept.push({ old, name });
    });
    if (kept.length === placeholders.length) return new Map();
    const renumber = new Map<number, number>();
    const renamed = kept.map((item, index) => {
      const next = index + 1;
      if (item.old !== next) renumber.set(item.old, next);
      return `[Image #${next}]`;
    });
    this.#clipboardCount = renamed.length;
    const other = this.#view.attachments.filter((name) => !/^\[Image #\d+\]$/u.test(name));
    this.#view = { ...this.#view, attachments: [...other, ...renamed] };
    this.#notify();
    return renumber;
  }

  copyText(text: string): void {
    this.copied.push(text);
    this.#view = { ...this.#view, notice: { text: "Copied to clipboard", tone: "success" } };
    this.#notify();
  }

  /** Mimics path-paste handling: `.png` pastes attach instead of inserting text. */
  pasteImagePaths(text: string): boolean {
    const trimmed = text.trim();
    if (/\s/u.test(trimmed) || !trimmed.endsWith(".png")) return false;
    this.attachImages([trimmed]);
    return true;
  }

  loginMcp(server: string): void {
    this.logins.push(server);
  }

  close(): void {
    this.closed = true;
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}

describe("TuiApp", () => {
  it("hands startup cancellation over only after raw input is installed", async () => {
    const session = new FakeSession(baseView());
    const stdin = new FakeStdin();
    const stdout = new FakeStdout(80);
    const controller = new AbortController();
    let ready!: () => void;
    const mounted = new Promise<void>((resolve) => { ready = resolve; });
    const running = renderTui({ session, interactive: true, patchConsole: false,
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: new FakeStdout(80) as unknown as NodeJS.WriteStream,
      startupSignal: controller.signal, onReady: () => { expect(stdin.isRaw).toBe(true); ready(); },
    });
    await mounted;
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    controller.abort();
    // Startup abort no longer owns an already-mounted interactive session.
    stdin.feed("\u0003");
    expect(await running).toBe(130);
    expect(stdin.isRaw).toBe(false);
  });

  it("enters the alternate screen before rendering and leaves it after exit", async () => {
    const session = new FakeSession(baseView());
    const stdin = new FakeStdin();
    const stdout = new FakeStdout(80);
    let ready!: () => void;
    const mounted = new Promise<void>((resolve) => { ready = resolve; });
    const running = renderTui({ session, interactive: true, patchConsole: false,
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: new FakeStdout(80) as unknown as NodeJS.WriteStream,
      onReady: ready,
    });
    await mounted;
    stdin.feed("\u0003");
    expect(await running).toBe(130);
    // Enter precedes every Ink frame (and its bracketed-paste toggle), and exit
    // trails Ink's own cleanup, so the screen is private for the whole session.
    expect(stdout.protocol).toContain("\u001b[?1049h");
    expect(stdout.protocol).toContain("\u001b[?1049l");
    expect(stdout.protocol.indexOf("\u001b[?1049h")).toBeLessThan(stdout.protocol.indexOf("\u001b[?1049l"));
  });

  it("skips the alternate screen when alternateScreen is false", async () => {
    const session = new FakeSession(baseView());
    const stdin = new FakeStdin();
    const stdout = new FakeStdout(80);
    let ready!: () => void;
    const mounted = new Promise<void>((resolve) => { ready = resolve; });
    const running = renderTui({ session, interactive: true, patchConsole: false, alternateScreen: false,
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: new FakeStdout(80) as unknown as NodeJS.WriteStream,
      onReady: ready,
    });
    await mounted;
    stdin.feed("\u0003");
    expect(await running).toBe(130);
    expect(stdout.protocol).not.toContain("\u001b[?1049h");
    expect(stdout.protocol).not.toContain("\u001b[?1049l");
  });
  it("renders the transcript, composer and degraded sandbox notice", () => {
    const session = new FakeSession(
      baseView({
        entries: [
          { id: "user-1", kind: "user", title: "user", text: "你好 world" },
          { id: "agent-1", kind: "agent", title: "agent", text: "Echo: 你好 world" },
          {
            id: "call-1",
            kind: "tool_call",
            title: "apply_patch",
            text: "",
            status: "ok",
            summary: "1 file (+1 -1)",
            details: ["src/a.ts (+1 -1)", "- world", "+ nexora"],
            outputLines: ["patched"],
          },
          { id: "pending:1", kind: "agent", title: "agent", text: "streaming…", pending: true },
        ],
        status: "completed",
      }),
    );
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    const frame = app.lastFrame() ?? "";

    expect(frame).toContain("nexora · thread-tui-1");
    expect(frame).toContain("> 你好 world");
    expect(frame).toContain("Echo: 你好 world");
    expect(frame).toContain("✓ Called apply_patch 1 file (+1 -1)");
    // Tool entries are folded by default: the summary line shows a disclosure
    // suffix, but the diff details and output preview stay hidden.
    expect(frame).toContain("▸ … 4 lines");
    expect(frame).not.toContain("    src/a.ts (+1 -1)");
    expect(frame).not.toContain("    - world");
    expect(frame).not.toContain("    + nexora");
    expect(frame).not.toContain("    patched");
    expect(frame).toContain("  streaming…");
    expect(frame).toContain("ready · scripted-chat · Enter sends");
    expect(frame).toContain("status: completed · projection: on · durability: none");
    expect(frame).not.toContain("OS isolation");
    expect(frame).not.toContain("\u001b[");
    app.unmount();
  });

  it("reports frame metrics to the render diagnostics without changing output", async () => {
    const session = new FakeSession(
      baseView({
        entries: [
          { id: "user-1", kind: "user", title: "user", text: "hello" },
          { id: "agent-1", kind: "agent", title: "agent", text: "world" },
        ],
      }),
    );
    const stdout = new FakeStdout(80);
    const stdin = new FakeStdin();
    const frames: TuiFrameMetrics[] = [];
    const diagnostics: TuiRenderDiagnostics = {
      config: () => undefined,
      frame: (metrics) => { frames.push(metrics); },
      resize: () => undefined,
    };
    const instance = renderInk(
      <TuiApp session={session} onExit={() => undefined} diagnostics={diagnostics} />,
      {
        exitOnCtrlC: false,
        interactive: true,
        patchConsole: false,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new FakeStdout(80) as unknown as NodeJS.WriteStream,
      },
    );
    await waitForFrame(() => frames.length > 0);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]).toMatchObject({ columns: 80, rows: 24, entryCount: 2, visibleEntries: 2 });
    expect(frames[0]!.estimatedFrameHeight).toBeGreaterThan(0);
    // The diagnostics prop only observes; it never leaks into the frame itself.
    const frame = stdout.lastFrame();
    expect(frame).not.toContain("\u001b[");
    instance.unmount();
  });

  it("shows status glyphs and verbs per paired status without colour", () => {
    const statuses: Array<[TuiEntry["status"], string]> = [
      ["ok", "✓ Called"],
      ["error", "✗ Called"],
      ["denied", "⊘ Called"],
      ["unknown_tool", "? Called"],
      [undefined, "◌ Calling"],
    ];
    for (const [status, expected] of statuses) {
      const session = new FakeSession(
        baseView({
          entries: [
            {
              id: "tool-status",
              kind: "tool_call",
              title: "read_file",
              text: "",
              ...(status === undefined ? {} : { status }),
              summary: "a.txt",
            },
          ],
        }),
      );
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      const frame = app.lastFrame() ?? "";
      expect(frame).toContain(`${expected} read_file a.txt`);
      expect(frame).not.toContain("\u001b[");
      app.unmount();
    }
  });

  it("truncates a CJK tool summary by display width instead of overflowing", async () => {
    const view = baseView({
      entries: [
        { id: "cjk", kind: "tool_call", title: "read_file", text: "", status: "ok", summary: "路径".repeat(30) },
      ],
    });
    const { instance, stdout } = renderTerminal(view, 40);
    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.length > 0);

    const frame = stripAnsi(stdout.lastFrame());
    expect(frame).toContain("✓ Called read_file");
    for (const line of frame.split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(40);
    }

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("attaches and detaches images without sending them as prompt text", async () => {
    const session = new FakeSession(baseView());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("/attach images/one.png\r");
    await flush();
    expect(session.attached).toEqual(["images/one.png"]);
    expect(session.submissions).toEqual([]);
    expect(app.lastFrame()).toContain("attachments: 1 image(s) · one.png");

    app.stdin.write("\r");
    await flush();
    expect(session.submissions).toEqual([""]);

    session.detachImages();
    await flush();
    expect(app.lastFrame()).not.toContain("attachments:");
    app.unmount();
  });

  it("attaches images via /image exactly like /attach", async () => {
    const session = new FakeSession(baseView());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("/image images/one.png\r");
    await flush();
    expect(session.attached).toEqual(["images/one.png"]);
    expect(session.submissions).toEqual([]);
    expect(app.lastFrame()).toContain("attachments: 1 image(s) · one.png");
    app.unmount();
  });

  it("explains /image without a path, keeping the input", async () => {
    for (const command of ["/image"]) {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write(`${command}\u001b`);
      await flush();
      app.stdin.write("\r");
      await flush();
      expect(app.lastFrame()).toContain(`! Usage: ${command} <path>`);
      expect(app.lastFrame()).toContain(`> ${command}▌`);
      expect(session.attached).toEqual([]);
      expect(session.submissions).toEqual([]);
      app.unmount();
    }
  });

  it("shows the attach error notice for /image, like /attach", async () => {
    for (const command of ["/image"]) {
      const session = new FakeSession(baseView());
      session.attachFailure = "Image could not be read";
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write(`${command} missing.png\r`);
      await flush();
      expect(app.lastFrame()).toContain("! Image could not be read");
      expect(app.lastFrame()).not.toContain("attachments:");
      expect(session.attached).toEqual([]);
      expect(session.submissions).toEqual([]);
      app.unmount();
    }
  });

  it("pastes a clipboard image via /paste-image without sending prompt text", async () => {
    const session = new FakeSession(baseView());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("/paste-image\r");
    await flush();
    expect(session.pastedImages).toEqual(["clipboard"]);
    expect(session.submissions).toEqual([]);
    expect(app.lastFrame()).toContain("> [Image #1]▌");
    expect(app.lastFrame()).toContain("attachments: 1 image(s) · [Image #1]");

    app.stdin.write("\r");
    await flush();
    expect(session.submissions).toEqual([""]);
    app.unmount();
  });

  it("explains /paste-image with arguments instead of reading the clipboard", async () => {
    const session = new FakeSession(baseView());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/paste-image now\r");
    await flush();
    expect(session.pastedImages).toEqual([]);
    expect(app.lastFrame()).toContain("! Usage: /paste-image");
    app.unmount();
  });

  describe("Ctrl+V clipboard image paste", () => {
    const ctrlV = "\u0016";

    it("inserts an [Image #N] placeholder at the cursor once per Ctrl+V", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("hi");
      await flush();
      app.stdin.write(ctrlV);
      await flush();
      expect(session.pastedImages).toEqual(["clipboard"]);
      expect(session.submissions).toEqual([]);
      expect(app.lastFrame()).toContain("> hi[Image #1]▌");
      expect(app.lastFrame()).toContain("attachments: 1 image(s) · [Image #1]");
      app.unmount();
    });

    it("keeps bracketed text paste on usePaste and leaves the clipboard untouched", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u001b[200~pasted text\u001b[201~");
      await flush();
      expect(app.lastFrame()).toContain("> pasted text▌");
      expect(session.pastedImages).toEqual([]);
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("does not trigger while a modal, picker or tool focus owns the keyboard", async () => {
      const overlays: Array<[string, Partial<TuiSessionView>]> = [
        ["approval", { approval: { title: "approval · read_file (read)", target: null } as TuiApprovalRequest }],
        ["resume picker", { picker: { items: [], index: 0 } }],
        ["model picker", { modelPicker: { items: [], index: 0 } }],
        ["help", { help: ["Help"] }],
        ["mcp panel", { mcpPanel: [] }],
        ["rule panel", { rulePanel: [] }],
        ["skill picker", { skillPicker: { items: [], index: 0 } }],
        ["command picker", { commandPicker: { items: [], index: 0 } }],
        ["permissions picker", { permissionsPicker: { items: permissionTiers, index: 0 } }],
        ["tool focus", { toolFocus: { active: true, id: null } }],
      ];
      for (const [label, view] of overlays) {
        const { instance, session, stdin } = renderTerminal(baseView(view), 80);
        stdin.feed(ctrlV);
        await flush();
        expect(session.pastedImages, label).toEqual([]);
        instance.unmount();
      }
    });

    it("does not trigger while slash candidates are open", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/");
      await flush();
      expect(app.lastFrame()).toContain("> /model");
      app.stdin.write(ctrlV);
      await flush();
      expect(session.pastedImages).toEqual([]);
      expect(app.lastFrame()).toContain("> /▌");
      app.unmount();
    });

    it("attaches bracketed pasted image paths instead of inserting the path text", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u001b[200~/tmp/shot.png\u001b[201~");
      await flush();
      expect(session.attached).toEqual(["/tmp/shot.png"]);
      expect(app.lastFrame()).toContain("attachments: 1 image(s) · shot.png");
      expect(app.lastFrame()).not.toContain("/tmp/shot.png");
      expect(session.pastedImages).toEqual([]);
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("keeps ordinary bracketed paste as text when path paste does not consume it", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u001b[200~see /tmp/shot.png\u001b[201~");
      await flush();
      expect(session.attached).toEqual([]);
      expect(app.lastFrame()).toContain("> see /tmp/shot.png▌");
      expect(session.pastedImages).toEqual([]);
      app.unmount();
    });

    it("does not attach pasted image paths while a modal or overlay owns the keyboard", async () => {
      const session = new FakeSession(baseView({ help: ["Help"] }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u001b[200~/tmp/shot.png\u001b[201~");
      await flush();
      expect(session.attached).toEqual([]);
      app.unmount();
    });

    it("does not crash when the session exposes no pasteImage", async () => {
      const session = new FakeSession(baseView());
      Object.defineProperty(session, "pasteImage", { value: undefined });
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write(ctrlV);
      await flush();
      expect(session.submissions).toEqual([]);
      expect(app.lastFrame()).toContain("Enter sends");
      app.unmount();
    });
  });

  describe("inline [Image #N] placeholders", () => {
    const ctrlV = "\u0016";
    const left = "\u001b[D";
    const home = "\u001b[H";

    it("inserts placeholders at the cursor and numbers them in attachment order", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("ac");
      app.stdin.write(left);
      await flush();
      app.stdin.write(ctrlV);
      await flush();
      expect(app.lastFrame()).toContain("> a[Image #1]▌c");

      app.stdin.write(ctrlV);
      await flush();
      expect(app.lastFrame()).toContain("> a[Image #1][Image #2]▌c");
      expect(app.lastFrame()).toContain("attachments: 2 image(s) · [Image #1], [Image #2]");
      expect(session.view().attachments).toEqual(["[Image #1]", "[Image #2]"]);
      app.unmount();
    });

    it("removes an attachment when its placeholder is deleted and renumbers the rest", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write(ctrlV);
      await flush();
      app.stdin.write(ctrlV);
      await flush();
      expect(app.lastFrame()).toContain("> [Image #1][Image #2]▌");

      // Place the cursor between the two tokens, then delete the first one.
      for (let index = 0; index < 10; index += 1) app.stdin.write(left);
      await flush();
      app.stdin.write("\u0015"); // Ctrl+U deletes "[Image #1]" before the cursor
      await flush();

      const frame = app.lastFrame() ?? "";
      expect(frame).toContain("> ▌[Image #1]");
      expect(frame).not.toContain("[Image #2]");
      expect(frame).toContain("attachments: 1 image(s) · [Image #1]");
      expect(session.view().attachments).toEqual(["[Image #1]"]);
      app.unmount();
    });

    it("keeps the image while editing text around the placeholder and drops it when the token breaks", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write(ctrlV);
      await flush();
      app.stdin.write("!");
      await flush();
      expect(app.lastFrame()).toContain("> [Image #1]!▌");
      expect(session.view().attachments).toEqual(["[Image #1]"]);

      app.stdin.write(left);
      app.stdin.write(left);
      app.stdin.write("x");
      await flush();
      expect(app.lastFrame()).toContain("> [Image #1x▌]!");
      expect(session.view().attachments).toEqual([]);
      expect(app.lastFrame()).not.toContain("attachments:");
      app.unmount();
    });

    it("clears placeholders and attachments on /detach", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write(ctrlV);
      await flush();
      expect(app.lastFrame()).toContain("attachments: 1 image(s) · [Image #1]");

      app.stdin.write(home);
      app.stdin.write("/detach ");
      await flush();
      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual([]);
      expect(session.view().attachments).toEqual([]);
      const frame = app.lastFrame() ?? "";
      expect(frame).not.toContain("attachments:");
      expect(frame).not.toContain("[Image #1]");
      app.unmount();
    });

    it("rejects a fifth paste without touching the existing placeholders", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      for (let index = 0; index < 4; index += 1) {
        app.stdin.write(ctrlV);
        await flush();
      }
      const before = "[Image #1][Image #2][Image #3][Image #4]";
      expect(app.lastFrame()).toContain(`> ${before}▌`);

      app.stdin.write(ctrlV);
      await flush();
      const frame = app.lastFrame() ?? "";
      expect(frame).toContain("! At most 4 images per Turn");
      expect(frame).toContain(`> ${before}▌`);
      expect(frame).toContain("attachments: 4 image(s)");
      expect(frame).not.toContain("[Image #5]");
      expect(session.view().attachments).toHaveLength(4);
      app.unmount();
    });

    it("submits plain text with placeholders stripped and keeps the attachments", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write(ctrlV);
      await flush();
      app.stdin.write(" describe this");
      await flush();
      expect(app.lastFrame()).toContain("> [Image #1] describe this▌");

      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual(["describe this"]);
      expect(app.lastFrame()).toContain("> ▌");
      app.unmount();
    });
  });

  it("submits a pasted chunk that ends with a newline", async () => {
    const session = new FakeSession(baseView());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("pasted prompt\r");
    await flush();
    expect(session.submissions).toEqual(["pasted prompt"]);
    expect(app.lastFrame()).toContain("> pasted prompt");
    app.unmount();
  });

  describe("multiline paste and newline keys", () => {
    // Bracketed paste wraps the pasted text in `\x1b[200~` … `\x1b[201~`, which
    // Ink routes to `usePaste` so it stays decoupled from the Enter key.
    const bracketed = (text: string): string => `\u001b[200~${text}\u001b[201~`;

    it("preserves a multi-line paste, normalising CRLF, instead of submitting it", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write(bracketed("first line\r\nsecond line"));
      await flush();
      expect(session.submissions).toEqual([]);
      expect(app.lastFrame()).toContain("first line");
      expect(app.lastFrame()).toContain("second line");

      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual(["first line\nsecond line"]);
      app.unmount();
    });

    it("inserts a newline on Shift+Enter instead of submitting", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("a");
      app.stdin.write("\u001b[13;2u"); // kitty keyboard protocol Shift+Enter
      app.stdin.write("b");
      await flush();
      expect(session.submissions).toEqual([]);

      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual(["a\nb"]);
      app.unmount();
    });

    it("inserts a newline on Ctrl+J instead of submitting", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("x");
      app.stdin.write("\n"); // Ctrl+J linefeed
      app.stdin.write("y");
      await flush();
      expect(session.submissions).toEqual([]);

      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual(["x\ny"]);
      app.unmount();
    });

    it("collapses a large paste to a placeholder and expands it on submit", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      const big = "word ".repeat(300); // 1500 chars, above the 1000-char threshold
      app.stdin.write(bracketed(big));
      await flush();
      expect(session.submissions).toEqual([]);
      expect(app.lastFrame()).toContain("[Pasted Content 1500 chars]");
      expect(app.lastFrame()).not.toContain("word word");

      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual([big]);
      app.unmount();
    });
  });

  it("composes and submits a message, then interrupts before exiting", async () => {
    const session = new FakeSession(baseView());
    const exits: number[] = [];
    const app = render(<TuiApp session={session} onExit={(code) => exits.push(code)} />);

    app.stdin.write("hel");
    app.stdin.write("lo");
    await flush();
    expect(app.lastFrame()).toContain("> hello");
    expect(session.submissions).toEqual([]);

    app.stdin.write("\r");
    await flush();
    expect(session.submissions).toEqual(["hello"]);
    // The footer lists the configured items, then the hint: the default order
    // is run-state, model, hint.
    expect(app.lastFrame()).toContain("running");
    expect(app.lastFrame()).toContain("scripted-chat · Ctrl+C interrupts");
    expect(app.lastFrame()).toContain("> hello");
    expect(app.lastFrame()).toContain("status: sampling");

    app.stdin.write("\u0003");
    await flush();
    expect(session.interrupts).toBe(1);
    expect(app.lastFrame()).toContain("! Interrupt requested");
    expect(exits).toEqual([]);

    app.stdin.write("\u0003");
    await flush();
    expect(exits).toEqual([130]);
  });

  it("opens the resume picker with Ctrl+R and confirms a Thread", async () => {
    const session = new FakeSession(baseView());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("\u0012");
    await flush();
    const opened = app.lastFrame() ?? "";
    expect(opened).toContain("resume · 2 thread(s)");
    expect(opened).toContain("> thread-a · active · 2026-10-30 10:15");
    expect(opened).toContain("  thread-b · archived · 2026-10-29 08:05");
    expect(opened).toContain("resume picker · Enter selects");

    app.stdin.write("j");
    await flush();
    expect(app.lastFrame()).toContain("> thread-b · archived");

    app.stdin.write("\r");
    await flush();
    expect(session.picked).toEqual(["thread-b"]);
    expect(app.lastFrame()).not.toContain("resume · 2 thread(s)");
    app.unmount();
  });

  it("closes the resume picker with Esc and ignores composer input", async () => {
    const session = new FakeSession(baseView());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("\u0012");
    await flush();
    app.stdin.write("hello");
    await flush();
    expect(session.submissions).toEqual([]);

    app.stdin.write("\u001b");
    await flush();
    expect(app.lastFrame()).not.toContain("resume · 2 thread(s)");
    expect(app.lastFrame()).toContain("ready · scripted-chat · Enter sends · Shift+Enter newline · Ctrl+V paste image");
    app.unmount();
  });

  it("shows an approval modal and resolves it with y or n", async () => {
    const session = new FakeSession(baseView({ running: true, status: "awaitingApproval" }));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    session.requestApproval({
      approvalId: "approval-1",
      toolName: "apply_patch",
      risk: "write",
      purpose: "execution",
      title: "approval · apply_patch (write)",
      target: "src/a.ts",
      argumentsHash: "sha256:abc",
    });
    await flush();
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain("! approval · apply_patch (write)");
    expect(frame).toContain("target: src/a.ts");
    expect(frame).toContain("y approve · n deny · Esc deny");
    expect(frame).toContain("approval pending · y/n");

    app.stdin.write("y");
    await flush();
    expect(session.decisions).toEqual(["approved"]);
    expect(app.lastFrame()).not.toContain("y approve · n deny");

    session.requestApproval({
      approvalId: "approval-2",
      toolName: "apply_patch",
      risk: "write",
      purpose: "metadata-loss",
      title: "approval · apply_patch (write)",
      target: null,
      argumentsHash: "sha256:def",
    });
    await flush();
    app.stdin.write("n");
    await flush();
    expect(session.decisions).toEqual(["approved", "denied"]);
    app.unmount();
  });

  it("denies with Esc and ignores composer input while approving", async () => {
    const session = new FakeSession(baseView({ running: true, status: "awaitingApproval" }));
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    session.requestApproval({
      approvalId: "approval-3",
      toolName: "read_file",
      risk: "read",
      purpose: null,
      title: "approval · read_file (read)",
      target: "a.txt",
      argumentsHash: "sha256:fff",
    });
    await flush();

    app.stdin.write("hi");
    await flush();
    expect(session.submissions).toEqual([]);

    app.stdin.write("\u001b");
    await flush();
    expect(session.decisions).toEqual(["denied"]);
    app.unmount();
  });

  it("shows estimated context usage and the last compaction checkpoint", () => {
    const session = new FakeSession(
      baseView({
        status: "compacting",
        usage: baseUsage({
          estimatedTokens: 12_345,
          availableTokens: 119_808,
          compactAtRatio: 0.8,
          compaction: {
            reason: "context_limit",
            phase: "pre_turn",
            strategy: "summarized",
            before: 12_345,
            after: 4_100,
            target: 4_100,
          },
        }),
      }),
    );
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    const frame = app.lastFrame() ?? "";

    expect(frame).toContain("context: ~12.3k / 119.8k (10%) · compact at 80%");
    expect(frame).toContain("compaction: summarized pre_turn (context_limit) 12.3k → 4.1k · target 4.1k");
    expect(frame).toContain("status: compacting");
    app.unmount();
  });

  it("renders exact token spend as its own status line", () => {
    const session = new FakeSession(
      baseView({
        usage: baseUsage({
          estimatedTokens: 1_200,
          availableTokens: 119_808,
          exact: {
            inputTokens: 400,
            outputTokens: 120,
            totalTokens: 520,
            cachedInputTokens: 300,
            reasoningOutputTokens: 60,
            serviceTier: "flex",
          },
        }),
      }),
    );
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    const frame = app.lastFrame() ?? "";

    expect(frame).toContain("context: ~1.2k / 119.8k (1%) · compact at 80%");
    expect(frame).toContain(
      "tokens: 400 in (300 cached) · 120 out (60 reasoning) · 520 total · tier flex",
    );
    app.unmount();
  });

  it("labels the context panel when no window budget is configured", () => {
    const session = new FakeSession(baseView());
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    expect(app.lastFrame()).toContain("context: unavailable (no sampling step yet)");
    expect(app.lastFrame()).not.toContain("compaction:");
    app.unmount();
  });

  it("keeps single-line chrome inside 80 columns and repaints on resize", async () => {
    const notice = `状态提示${"很长的说明文字".repeat(6)}`;
    const { instance, stdout } = renderTerminal(baseView({ notice: { text: notice, tone: "muted" } }), 80);
    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.length > 0);

    const narrow = stdout.lastFrame();
    expect(narrow).toContain("─".repeat(79));
    const noticeLine = narrow.split("\n").find((line) => line.startsWith("! ")) ?? "";
    expect(noticeLine.endsWith("…")).toBe(true);
    expect(displayWidth(noticeLine)).toBeLessThanOrEqual(80);
    for (const line of narrow.split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(80);
    }

    const framesBefore = stdout.frames.length;
    stdout.resize(120);
    await waitForFrame(() => stdout.frames.length > framesBefore);
    await instance.waitUntilRenderFlush();
    const wide = stdout.lastFrame();
    expect(wide).toContain("─".repeat(119));
    expect(wide).toContain(`! ${notice}`);
    for (const line of wide.split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(120);
    }

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("wraps transcript text instead of truncating it", async () => {
    const text = "你好 world ".repeat(12).trim();
    const { instance, stdout } = renderTerminal(
      baseView({ entries: [{ id: "agent-1", kind: "agent", title: "agent", text }] }),
      80,
    );
    await instance.waitUntilRenderFlush();
    await waitForFrame(() => stdout.frames.length > 0);

    const frame = stripAnsi(stdout.lastFrame());
    const rendered = frame
      .split("\n")
      .filter((line) => line.startsWith("  ") && !line.startsWith("  y ") && !line.startsWith("  target:"))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(rendered).toContain("你好 world 你好 world");
    for (const line of frame.split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(80);
    }

    instance.unmount();
    await instance.waitUntilExit();
    instance.cleanup();
  });

  it("renders the model picker and the current model in the status line", () => {
    const view = baseView({
      model: { provider: "gateway", id: "chat-model" },
      modelPicker: {
        index: 1,
        items: [
          { provider: "openai", id: "gpt-5.1", kind: "openai-responses", available: true, note: null },
          { provider: "gateway", id: "chat-model", kind: "openai-chat", available: true, note: "no images" },
          { provider: "locked", id: "paid", kind: "openai-chat", available: false, note: null },
        ],
      },
    });
    const { stdout } = renderTerminal(view, 100);
    const frame = stripAnsi(stdout.frames.at(-1) ?? "");
    expect(frame).toContain("model · 3 option(s)");
    expect(frame).toContain("> gateway / chat-model · openai-chat · no images");
    expect(frame).toContain("locked / paid · openai-chat · no credential");
    expect(frame).toContain("model picker · Enter switches the next Turn");
  });

  it("renders the footer items the configuration asks for", () => {
    const view = baseView({ usage: baseUsage({ estimatedTokens: 20_000, availableTokens: 100_000 }) });
    const { stdout } = renderTerminal(view, 120, ["model", "provider", "context-used"]);
    const frame = stripAnsi(stdout.frames.at(-1) ?? "");
    expect(frame).toContain("scripted-chat · scripted · 20%");
    // The key hints stay last so discoverability does not depend on the order.
    expect(frame).toContain("Enter sends · Shift+Enter newline · Ctrl+V paste image · Ctrl+R resume");
  });

  describe("startup card and composer", () => {
    const welcome = { version: "9.9.9", directory: "~/work/nexora", provider: "deepseek", networkModel: true };

    it("shows the logo, session facts and tips while the transcript is empty", () => {
      const { stdout } = renderTerminal(baseView(), 100, undefined, welcome);
      const frame = stripAnsi(stdout.frames.at(-1) ?? "");
      expect(frame).toContain("╭");
      expect(frame).toContain("███╗");
      expect(frame).toContain("nexora v9.9.9");
      expect(frame).toContain("~/work/nexora");
      expect(frame).toContain("Ctrl+R");
      expect(frame).not.toContain("nexora · thread-tui-1");
      for (const line of frame.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(100);
    });

    it("collapses to the one-line header once the conversation starts", () => {
      const view = baseView({ entries: [{ id: "u1", kind: "user", title: "user", text: "hi" }] });
      const { stdout } = renderTerminal(view, 100, undefined, welcome);
      const frame = stripAnsi(stdout.frames.at(-1) ?? "");
      expect(frame).toContain("nexora · thread-tui-1");
      expect(frame).not.toContain("███╗");
    });

    it("uses a smaller logo on a narrow terminal and stays inside the width", () => {
      const { stdout } = renderTerminal(baseView(), 40, undefined, welcome);
      const frame = stripAnsi(stdout.frames.at(-1) ?? "");
      expect(frame).not.toContain("███╗");
      expect(frame).toContain("█   █ █████ █   █");
      for (const line of frame.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(40);
    });

    it("keeps the old header when no welcome content is given", () => {
      const { stdout } = renderTerminal(baseView(), 100);
      expect(stripAnsi(stdout.frames.at(-1) ?? "")).toContain("nexora · thread-tui-1");
    });

    it("shows the idle placeholder, the running placeholder and hides the placeholder once typing", async () => {
      const idleRender = renderTerminal(baseView(), 100);
      expect(stripAnsi(idleRender.stdout.frames.at(-1) ?? "")).toContain(COMPOSER_PLACEHOLDER_IDLE);
      idleRender.instance.unmount();
      const running = renderTerminal(baseView({ running: true }), 100).stdout;
      expect(stripAnsi(running.frames.at(-1) ?? "")).toContain(COMPOSER_PLACEHOLDER_RUNNING);

      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      expect(app.lastFrame()).toContain(COMPOSER_PLACEHOLDER_IDLE);
      app.stdin.write("x");
      await flush();
      expect(app.lastFrame()).not.toContain(COMPOSER_PLACEHOLDER_IDLE);
      expect(app.lastFrame()).toContain("> x");
      app.unmount();
    });

    it("counts wrapped placeholder rows in chrome metrics on a narrow terminal", async () => {
      const session = new FakeSession(baseView());
      const stdout = new FakeStdout(24);
      const stdin = new FakeStdin();
      const frames: TuiFrameMetrics[] = [];
      const diagnostics: TuiRenderDiagnostics = {
        config: () => undefined,
        frame: (metrics) => { frames.push(metrics); },
        resize: () => undefined,
      };
      const instance = renderInk(
        <TuiApp session={session} onExit={() => undefined} diagnostics={diagnostics} />,
        {
          exitOnCtrlC: false,
          interactive: true,
          patchConsole: false,
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: new FakeStdout(24) as unknown as NodeJS.WriteStream,
        },
      );
      await waitForFrame(() => frames.length > 0);
      const placeholderRows = wrappedLineCount(`> ${CURSOR_BLOCK} ${COMPOSER_PLACEHOLDER_IDLE}`, 24 - 4);
      expect(placeholderRows).toBeGreaterThan(1);
      expect(frames.at(-1)!.chromeRows).toBe(8 + placeholderRows);
      instance.unmount();
    });

    it("shows the cursor block in the empty composer (no colour = steady)", () => {
      const frame = stripAnsi(renderTerminal(baseView(), 100).stdout.frames.at(-1) ?? "");
      expect(frame).toContain(`> ▌ ${COMPOSER_PLACEHOLDER_IDLE}`);
    });

    it("hides the cursor and placeholder while a modal owns the keyboard", () => {
      const view = baseView({ approval: { title: "approval · apply_patch (write)", target: "src/a.ts" } as TuiApprovalRequest });
      const frame = stripAnsi(renderTerminal(view, 100).stdout.frames.at(-1) ?? "");
      expect(frame).not.toContain(COMPOSER_PLACEHOLDER_IDLE);
      expect(frame).not.toContain("▌");
    });
  });
  describe("slash command candidates", () => {
    const down = "\u001b[B";
    const up = "\u001b[A";

    it("opens on a slash, filters by prefix and hides when nothing matches", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/");
      await flush();
      let frame = app.lastFrame() ?? "";
      expect(frame).toContain("> /model");
      expect(frame).toContain("  /attach");
      expect(frame).toContain("  /detach");
      expect(frame).toContain("  /help");
      expect(frame).not.toContain("\u001b[");

      app.stdin.write("d");
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).toContain("> /detach");
      expect(frame).not.toContain("attach an image");

      app.stdin.write("x");
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).not.toContain("clear attached images");
      expect(frame).toContain("> /dx");
      app.unmount();
    });

    it("moves the highlight with the arrow keys and completes with Tab", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/");
      await flush();
      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).toContain("> /attach");
      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> /model");

      app.stdin.write(down);
      await flush();
      app.stdin.write("\t");
      await flush();
      expect(app.lastFrame()).toContain("> /attach ▌");
      expect(app.lastFrame()).not.toContain("clear attached images");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("completes with Enter instead of submitting a half-typed command", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/at");
      await flush();
      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual([]);
      expect(app.lastFrame()).toContain("> /attach ▌");

      app.stdin.write("pic.png\r");
      await flush();
      expect(session.attached).toEqual(["pic.png"]);
      app.unmount();
    });

    it("completes /model with a trailing space and still runs the full command", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/mo");
      await flush();
      app.stdin.write("\t");
      await flush();
      expect(app.lastFrame()).toContain("> /model ▌");
      app.stdin.write("gpt\r");
      await flush();
      expect(session.modelCommands).toEqual(["/model gpt"]);
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("runs a fully typed command on Enter", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/detach");
      await flush();
      session.attachImages(["a.png"]);
      await flush();
      app.stdin.write("\r");
      await flush();
      expect(session.attached).toEqual([]);
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("does not route /modelfoo or /attached to the built-in commands", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      for (const text of ["/modelfoo", "/attached x.png", "/detaches"]) {
        app.stdin.write(`${text}\u001b`);
        await flush();
        app.stdin.write("\r");
        await flush();
        expect(app.lastFrame()).toContain(`! Unknown command ${text.split(" ")[0]}`);
        // The text is still in the composer to be corrected.
        expect(app.lastFrame()).toContain(`> ${text}▌`);
        for (let index = 0; index < text.length; index += 1) app.stdin.write("\u007f");
        await flush();
      }
      expect(session.modelCommands).toEqual([]);
      expect(session.attached).toEqual([]);
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("keeps an unknown slash command in the composer and does not send it", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/nosuch some text\r");
      await flush();
      expect(session.submissions).toEqual([]);
      expect(app.lastFrame()).toContain("! Unknown command /nosuch");
      expect(app.lastFrame()).toContain("> /nosuch some text▌");
      app.unmount();
    });

    it("still sends slash-prefixed paths as prompts", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/usr/bin/env why is this here\r");
      await flush();
      expect(session.submissions).toEqual(["/usr/bin/env why is this here"]);
      app.unmount();
    });

    it("routes /mcp login <name> to the session and explains a malformed /mcp", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/mcp login remote\r");
      await flush();
      expect(session.logins).toEqual(["remote"]);
      expect(session.submissions).toEqual([]);
      expect(session.view().mcpPanel).toBeNull();
      app.unmount();

      const malformed = new FakeSession(baseView());
      const other = render(<TuiApp session={malformed} onExit={() => undefined} />);
      other.stdin.write("/mcp login\r");
      await flush();
      expect(other.lastFrame()).toContain("! Usage: /mcp [login <name>]");
      expect(malformed.logins).toEqual([]);
      expect(malformed.submissions).toEqual([]);
      other.unmount();
    });

    it("explains /attach without a path and /detach with one, keeping the input", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/attach\u001b");
      await flush();
      app.stdin.write("\r");
      await flush();
      expect(app.lastFrame()).toContain("! Usage: /attach <path>");
      expect(session.attached).toEqual([]);
      expect(session.submissions).toEqual([]);
      app.unmount();

      const second = new FakeSession(baseView());
      const other = render(<TuiApp session={second} onExit={() => undefined} />);
      other.stdin.write("/detach now\r");
      await flush();
      expect(other.lastFrame()).toContain("! Usage: /detach");
      expect(second.submissions).toEqual([]);
      other.unmount();
    });

    it("closes on Esc but keeps the input, and reopens after an edit", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/a");
      await flush();
      expect(app.lastFrame()).toContain("> /attach");
      app.stdin.write("\u001b");
      await flush();
      expect(app.lastFrame()).not.toContain("attach an image");
      expect(app.lastFrame()).toContain("> /a▌");

      app.stdin.write("t");
      await flush();
      expect(app.lastFrame()).toContain("attach an image");
      app.unmount();
    });

    it("stays hidden while a modal owns the keyboard", async () => {
      const picker = renderTerminal(baseView({ picker: { items: [], index: 0 } }), 80);
      picker.stdin.feed("/");
      await flush();
      expect(stripAnsi(picker.stdout.lastFrame())).not.toContain("attach an image");
      picker.instance.unmount();

      const model = renderTerminal(baseView({ modelPicker: { items: [], index: 0 } }), 80);
      model.stdin.feed("/");
      await flush();
      expect(stripAnsi(model.stdout.lastFrame())).not.toContain("attach an image");
      model.instance.unmount();

      const approval = new FakeSession(baseView({ running: true, status: "awaitingApproval" }));
      const app = render(<TuiApp session={approval} onExit={() => undefined} />);
      approval.requestApproval({
        approvalId: "a", toolName: "read_file", risk: "read", purpose: null,
        title: "approval · read_file (read)", target: null, argumentsHash: "sha256:x",
      });
      app.stdin.write("/");
      await flush();
      expect(app.lastFrame()).not.toContain("attach an image");
      app.unmount();
    });

    it("keeps candidate rows inside the terminal width", async () => {
      for (const columns of [20, 40, 80]) {
        const { instance, stdout, stdin } = renderTerminal(baseView(), columns);
        stdin.feed("/");
        await flush();
        const frame = stripAnsi(stdout.lastFrame());
        expect(frame).toContain("> /model");
        for (const line of frame.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(columns);
        instance.unmount();
      }
    });
  });

  describe("mcp panel", () => {
    const mcpServers: TuiMcpServerSummary[] = [
      { name: "files", status: "connected", toolCount: 3, readOnly: true, authStatus: "none" },
      { name: "gh", status: "failed", errorCode: "mcp_tools_unavailable", toolCount: 0, readOnly: false, authStatus: "none" },
      { name: "remote", status: "failed", errorCode: "mcp_auth_required", toolCount: 0, readOnly: false, authStatus: "needs-login" },
      { name: "oauth", status: "connected", toolCount: 1, readOnly: false, authStatus: "authenticated" },
    ];

    it("renders each server's status word, tool count and annotations without colour", () => {
      const session = new FakeSession(baseView({ mcpPanel: mcpServers }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      const frame = app.lastFrame() ?? "";
      expect(frame).toContain("mcp · 4 server(s)");
      expect(frame).toContain("• files: connected (3 tools) · read-only");
      expect(frame).toContain("• gh: failed (0 tools) · mcp_tools_unavailable");
      expect(frame).toContain("• remote: needs-login (0 tools) · mcp_auth_required");
      expect(frame).toContain("• oauth: connected (1 tool) · auth: authenticated");
      expect(frame).toContain("Esc closes");
      expect(frame).not.toContain("\u001b[");
      app.unmount();
    });

    it("shows the empty state when no server is configured", () => {
      const session = new FakeSession(baseView({ mcpPanel: [] }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      const frame = app.lastFrame() ?? "";
      expect(frame).toContain("mcp · 0 server(s)");
      expect(frame).toContain("No MCP servers configured.");
      app.unmount();
    });

    it("opens the panel with /mcp and closes it with Esc", async () => {
      const session = new FakeSession(baseView());
      session.mcpServers = mcpServers;
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/mcp\r");
      await flush();
      expect(app.lastFrame()).toContain("mcp · 4 server(s)");
      expect(app.lastFrame()).toContain("• files: connected (3 tools)");
      expect(session.submissions).toEqual([]);

      app.stdin.write("\u001b");
      await flush();
      expect(app.lastFrame()).not.toContain("• files: connected");
      expect(app.lastFrame()).toContain("Enter sends");
      app.unmount();
    });

    it("truncates panel rows by display width on a narrow terminal", async () => {
      const { instance, stdout } = renderTerminal(baseView({ mcpPanel: mcpServers }), 30);
      await instance.waitUntilRenderFlush();
      await waitForFrame(() => stdout.frames.length > 0);
      const frame = stripAnsi(stdout.lastFrame());
      expect(frame).toContain("• files: connected");
      for (const line of frame.split("\n")) {
        expect(displayWidth(line)).toBeLessThanOrEqual(30);
      }
      instance.unmount();
      await instance.waitUntilExit();
      instance.cleanup();
    });
  });

  describe("skill picker and rule panel", () => {
    const skills: TuiSkillSummary[] = [
      { name: "pdf", description: "Read PDF files" },
      { name: "xlsx", description: "Edit spreadsheets" },
    ];
    const rules: TuiRuleSummary[] = [{ name: "code-style.md" }, { name: "naming.md" }];

    it("lists skill candidates as name: description and inserts $name on Enter", async () => {
      const session = new FakeSession(baseView());
      session.skills = skills;
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/skill\r");
      await flush();
      let frame = app.lastFrame() ?? "";
      expect(frame).toContain("skill · 2 skill(s)");
      expect(frame).toContain("> pdf: Read PDF files");
      expect(frame).toContain("  xlsx: Edit spreadsheets");
      expect(frame).toContain("Enter insert · Esc cancel · j/k move");
      expect(session.submissions).toEqual([]);

      app.stdin.write("j");
      await flush();
      expect(app.lastFrame()).toContain("> xlsx: Edit spreadsheets");

      app.stdin.write("\r");
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).toContain("> $xlsx ▌");
      expect(frame).not.toContain("skill · 2 skill(s)");
      // Nothing is submitted: the sigil waits for the user's own Enter.
      expect(session.submissions).toEqual([]);
      expect(frame).not.toContain("\u001b[");
      app.unmount();
    });

    it("shows the empty state when no skills are found", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("/skill\r");
      await flush();
      expect(app.lastFrame()).toContain("skill · 0 skill(s)");
      expect(app.lastFrame()).toContain("No skills found in ~/.nexora/skills");
      app.unmount();
    });

    it("closes the skill picker with Esc", async () => {
      const session = new FakeSession(baseView());
      session.skills = skills;
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("/skill\r");
      await flush();
      app.stdin.write("\u001b");
      await flush();
      expect(app.lastFrame()).not.toContain("skill · 2 skill(s)");
      expect(app.lastFrame()).toContain("Enter sends");
      app.unmount();
    });

    it("explains /skill with arguments instead of opening it", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("/skill extra\r");
      await flush();
      expect(app.lastFrame()).toContain("! Usage: /skill");
      expect(app.lastFrame()).not.toContain("skill · ");
      app.unmount();
    });

    it("lists rule file names and closes with Esc", async () => {
      const session = new FakeSession(baseView());
      session.rules = rules;
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/rule\r");
      await flush();
      let frame = app.lastFrame() ?? "";
      expect(frame).toContain("rules · 2 file(s)");
      expect(frame).toContain("• code-style.md");
      expect(frame).toContain("• naming.md");
      expect(frame).toContain("Esc closes");
      expect(session.submissions).toEqual([]);

      app.stdin.write("\u001b");
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).not.toContain("rules · 2 file(s)");
      expect(frame).not.toContain("\u001b[");
      app.unmount();
    });

    it("shows the empty state when no rules are found", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("/rule\r");
      await flush();
      expect(app.lastFrame()).toContain("rules · 0 file(s)");
      expect(app.lastFrame()).toContain("No rules found in ~/.nexora/rules");
      app.unmount();
    });

    it("keeps skill and rule rows inside the terminal width", async () => {
      const wideSkills: TuiSkillSummary[] = [{ name: "说明", description: "很长的中文说明文字".repeat(5) }];
      for (const columns of [30, 60]) {
        const skillSession = new FakeSession(baseView({ skillPicker: { items: wideSkills, index: 0 } }));
        const skillApp = render(<TuiApp session={skillSession} onExit={() => undefined} columns={columns} />);
        for (const line of (skillApp.lastFrame() ?? "").split("\n")) {
          expect(displayWidth(line)).toBeLessThanOrEqual(Math.max(columns, 80));
        }
        skillApp.unmount();

        const ruleSession = new FakeSession(baseView({ rulePanel: [{ name: "路径很长很长.md" }] }));
        const ruleApp = render(<TuiApp session={ruleSession} onExit={() => undefined} columns={columns} />);
        for (const line of (ruleApp.lastFrame() ?? "").split("\n")) {
          expect(displayWidth(line)).toBeLessThanOrEqual(Math.max(columns, 80));
        }
        ruleApp.unmount();
      }
    });
  });

  describe("composer cursor editing", () => {
    const left = "\u001b[D";
    const up = "\u001b[A";
    const down = "\u001b[B";
    const home = "\u001b[H";
    const end = "\u001b[F";
    const del = "\u001b[3~";

    it("moves the cursor left and inserts in the middle", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("abc");
      await flush();
      app.stdin.write(left);
      await flush();
      expect(app.lastFrame()).toContain("> ab▌c");

      app.stdin.write("X");
      await flush();
      expect(app.lastFrame()).toContain("> abX▌c");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("Backspace deletes the grapheme before the cursor", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("abc");
      app.stdin.write(left);
      await flush();
      app.stdin.write("\u007f");
      await flush();
      expect(app.lastFrame()).toContain("> a▌c");
      app.unmount();
    });

    it("Delete removes the grapheme after the cursor", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("abc");
      app.stdin.write("\u0001"); // Ctrl+A to line start
      await flush();
      app.stdin.write(del);
      await flush();
      expect(app.lastFrame()).toContain("> ▌bc");
      app.unmount();
    });

    it("Home/End and Ctrl+A/Ctrl+E jump to line boundaries", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("abc");
      await flush();
      app.stdin.write(home);
      await flush();
      expect(app.lastFrame()).toContain("> ▌abc");
      app.stdin.write(end);
      await flush();
      expect(app.lastFrame()).toContain("> abc▌");
      app.stdin.write("\u0001");
      await flush();
      expect(app.lastFrame()).toContain("> ▌abc");
      app.stdin.write("\u0005");
      await flush();
      expect(app.lastFrame()).toContain("> abc▌");
      app.unmount();
    });

    it("moves up and down across hard newlines", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("ab");
      app.stdin.write("\u001b[13;2u"); // Shift+Enter
      app.stdin.write("cd");
      await flush();
      expect(app.lastFrame()).toContain("cd▌");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("ab▌");
      expect(app.lastFrame()).not.toContain("cd▌");

      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).toContain("cd▌");
      app.unmount();
    });

    it("keeps the cursor on a grapheme boundary for CJK text", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("你好");
      await flush();
      app.stdin.write(left);
      await flush();
      expect(app.lastFrame()).toContain("> 你▌好");
      app.unmount();
    });

    it("pastes at the cursor and leaves the cursor after the paste", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("ac");
      app.stdin.write(left);
      await flush();
      app.stdin.write("\u001b[200~b\u001b[201~"); // bracketed paste "b"
      await flush();
      expect(app.lastFrame()).toContain("> ab▌c");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("places the large-paste placeholder at the cursor with the cursor after it", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("ac");
      app.stdin.write(left);
      await flush();
      const big = "word ".repeat(300); // 1500 chars, above the threshold
      app.stdin.write(`\u001b[200~${big}\u001b[201~`);
      await flush();
      expect(app.lastFrame()).toContain("a[Pasted Content 1500 chars]▌c");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("Ctrl+K deletes to line end and Ctrl+U to line start", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("abc");
      app.stdin.write(left);
      await flush();
      app.stdin.write("\u000b"); // Ctrl+K deletes "c"
      await flush();
      expect(app.lastFrame()).toContain("> ab▌");
      app.unmount();

      const second = new FakeSession(baseView());
      const other = render(<TuiApp session={second} onExit={() => undefined} />);
      other.stdin.write("abc");
      other.stdin.write(left);
      await flush();
      other.stdin.write("\u0015"); // Ctrl+U deletes "ab"
      await flush();
      expect(other.lastFrame()).toContain("> ▌c");
      other.unmount();
    });

    it("deletes the word before the cursor with Ctrl+W", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("one two three");
      await flush();
      app.stdin.write("\u0017"); // Ctrl+W
      await flush();
      expect(app.lastFrame()).toContain("> one two ▌");
      app.unmount();
    });

    it("moves by word with Alt+B and Alt+F", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("one two three");
      await flush();
      app.stdin.write("\u001bb"); // Alt+B
      await flush();
      expect(app.lastFrame()).toContain("one two ▌three");

      app.stdin.write("\u001bf"); // Alt+F
      await flush();
      expect(app.lastFrame()).toContain("one two three▌");
      app.unmount();
    });
  });

  describe("composer input history", () => {
    const up = "\u001b[A";
    const down = "\u001b[B";

    it("recalls older entries with Up, newer with Down, and restores the draft", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("first", "second");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("draft");
      await flush();
      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> second▌");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> first▌");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> first▌");

      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).toContain("> second▌");

      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).toContain("> draft▌");

      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).toContain("> draft▌");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("moves the cursor up before recalling history in a multi-line draft", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("older");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("ab");
      app.stdin.write("\u001b[13;2u"); // Shift+Enter
      app.stdin.write("cd");
      await flush();
      expect(app.lastFrame()).toContain("cd▌");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("ab▌");
      expect(app.lastFrame()).not.toContain("> older");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> older▌");
      app.unmount();
    });

    it("moves through a recalled multi-line entry before switching history again", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("older", "line1\nline2");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("line2▌");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("line1▌");

      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).toContain("line2▌");

      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).not.toContain("line1");
      expect(app.lastFrame()).not.toContain("line2");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("line2▌");
      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("line1▌");
      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> older▌");
      app.unmount();
    });

    it("leaves arrow keys to slash candidates instead of recalling history", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("old prompt");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/");
      await flush();
      expect(app.lastFrame()).toContain("> /model");

      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).toContain("> /attach");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> /model");
      expect(app.lastFrame()).not.toContain("> old prompt");
      app.unmount();
    });

    it("does not recall history while a modal, picker, approval or browse mode owns the keys", async () => {
      const pickerSession = new FakeSession(baseView());
      const cases: Array<[string, Partial<TuiSessionView>]> = [
        ["model picker", {
          modelPicker: {
            items: [{ provider: "scripted", id: "scripted-chat", kind: "openai-responses", available: true, note: null }],
            index: 0,
          },
        }],
        ["help", { help: ["help line"] }],
        ["approval", { approval: { title: "approval · apply_patch (write)", target: "src/a.ts" } as TuiApprovalRequest }],
        ["resume picker", { picker: { items: pickerSession.threadItems, index: 0 } }],
        ["tool focus", {
          entries: [{ id: "tool-a", kind: "tool_call", title: "read_file", text: "", status: "ok", summary: "a.txt" }],
          toolFocus: { active: true, id: "tool-a" },
        }],
      ];
      for (const [label, overrides] of cases) {
        const session = new FakeSession(baseView(overrides));
        session.historyEntries.push("old prompt");
        const app = render(<TuiApp session={session} onExit={() => undefined} />);
        app.stdin.write(up);
        app.stdin.write(down);
        await flush();
        expect(app.lastFrame() ?? "", label).not.toContain("old prompt");
        app.unmount();
      }
    });

    it("keeps a large-paste draft across history recall and clears it on submit", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("previous prompt");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      const big = "word ".repeat(300); // 1500 chars, above the placeholder threshold
      app.stdin.write(`\u001b[200~${big}\u001b[201~`);
      await flush();
      expect(app.lastFrame()).toContain("[Pasted Content 1500 chars]");

      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> previous prompt▌");

      app.stdin.write(down);
      await flush();
      expect(app.lastFrame()).toContain("[Pasted Content 1500 chars]");

      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual([big]);

      app.stdin.write("\u0003"); // interrupt so the next submit is accepted
      await flush();
      app.stdin.write(up);
      await flush();
      expect(app.lastFrame()).toContain("> previous prompt▌");
      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual([big, "previous prompt"]);
      app.unmount();
    });
  });

  describe("composer suggestions (ghost candidates)", () => {
    const up = "\u001b[A";
    const down = "\u001b[B";
    const tab = "\t";

    it("shows the ghost suffix and Tab fills the full candidate without submitting", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("hello world");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("hel");
      await flush();
      let frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("> hel▌lo world");
      expect(session.submissions).toEqual([]);

      app.stdin.write(tab);
      await flush();
      frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("> hello world▌");
      expect(frame).not.toContain("world▌lo world");
      expect(session.submissions).toEqual([]);

      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual(["hello world"]);
      app.unmount();
    });

    it("submits only the typed prefix on Enter, never the ghost suffix", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("hello world");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("hel");
      await flush();
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("> hel▌lo world");
      app.stdin.write("\r");
      await flush();
      expect(session.submissions).toEqual(["hel"]);
      app.unmount();
    });

    it("accepts a multi-line candidate in full on Tab while showing a single-line ghost", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("line one\nline two");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("lin");
      await flush();
      let frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("> lin▌e one");
      expect(frame).not.toContain("▌e one\n");

      app.stdin.write(tab);
      await flush();
      frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("> line one");
      expect(frame).toContain("line two▌");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("hides the ghost on Esc and recomputes it after editing or cursor movement", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("hello world");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("hel");
      await flush();
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("> hel▌lo world");
      app.stdin.write("\u001b");
      await flush();
      let frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("> hel▌");
      expect(frame).not.toContain("lo world");

      app.stdin.write("l");
      await flush();
      frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("> hell▌o world");

      app.stdin.write("\u001b");
      await flush();
      expect(stripAnsi(app.lastFrame() ?? "")).not.toContain("lo world");
      app.stdin.write("\u001b[D"); // left: cursor leaves the end
      await flush();
      app.stdin.write("\u001b[C"); // right: cursor returns to the end
      await flush();
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("> hell▌o world");
      app.unmount();
    });

    it("keeps slash candidate Tab completion and hides the ghost while slash candidates are open", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("/model foo");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/mo");
      await flush();
      let frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("> /model");
      expect(frame).not.toContain("del foo");

      app.stdin.write(tab);
      await flush();
      frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("> /model ▌");
      expect(frame).not.toContain("> /model foo▌");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("keeps Shift+Tab bound to bypass when a ghost candidate is visible", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("hello world");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("hel");
      await flush();
      app.stdin.write("\u001b[Z");
      await flush();
      expect(session.bypassToggles).toBe(1);
      expect(session.view().bypass).toBe(true);
      expect(session.submissions).toEqual([]);
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("> hel▌lo world");
      app.unmount();
    });

    it("leaves Up/Down history recall unchanged while a ghost is visible", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push("first prompt", "hello world");
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("hel");
      await flush();
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("> hel▌lo world");

      app.stdin.write(up);
      await flush();
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("> hello world▌");
      expect(stripAnsi(app.lastFrame() ?? "")).not.toContain("world▌lo");

      app.stdin.write(down);
      await flush();
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("> hel▌lo world");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });

    it("wraps a long ghost candidate on a narrow terminal without overflowing the frame", async () => {
      const session = new FakeSession(baseView());
      session.historyEntries.push(`hola ${"mundo ".repeat(40).trim()}`);
      const stdout = new FakeStdout(32);
      stdout.rows = 24;
      const stdin = new FakeStdin();
      const instance = renderInk(
        <TuiApp session={session} onExit={() => undefined} />,
        {
          debug: true,
          exitOnCtrlC: false,
          interactive: true,
          patchConsole: false,
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: new FakeStdout(32) as unknown as NodeJS.WriteStream,
        },
      );
      await waitForFrame(() => stdout.frames.length > 0);
      await flush();
      stdin.feed("hola ");
      await waitForFrame(() => stdout.lastFrame().includes("mundo"));
      await flush();
      const frame = stdout.lastFrame();
      expect(frame).toContain("hola");
      expect(frame).toContain("mundo");
      expect(frame.replace(/\n$/u, "").split("\n").length).toBeLessThanOrEqual(24);
      for (const line of frame.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(32);
      expect(stdout.frames.some((raw) => raw.includes("\u001b[2J\u001b[3J\u001b[H"))).toBe(false);
      instance.unmount();
    });
  });
  describe("composer selection and right-click copy", () => {
    const shiftLeft = "\u001b[1;2D";
    const shiftRight = "\u001b[1;2C";
    const left = "\u001b[D";
    const rightClick = "\u001b[<2;10;10M";

    it("extends and shrinks a composer selection with Shift+Left/Right and copies it on right-click", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("abc");
      await flush();
      app.stdin.write(shiftLeft);
      app.stdin.write(shiftLeft);
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["bc"]);
      expect(app.lastFrame()).toContain("! Copied to clipboard");

      // The selection stays active after copying; Shift+Right shrinks it.
      app.stdin.write(shiftRight);
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["bc", "c"]);

      // A normal arrow movement clears the selection.
      app.stdin.write(left);
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["bc", "c"]);
      app.unmount();
    });

    it("replaces and deletes composer selections with typing, Backspace and Delete", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("abcd");
      await flush();
      app.stdin.write(shiftLeft);
      app.stdin.write(shiftLeft);
      await flush();
      app.stdin.write("X");
      await flush();
      expect(app.lastFrame()).toContain("> abX▌");
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual([]);

      app.stdin.write(shiftLeft);
      await flush();
      app.stdin.write("\u007f");
      await flush();
      expect(app.lastFrame()).toContain("> ab▌");
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual([]);

      app.stdin.write(shiftLeft);
      await flush();
      app.stdin.write("\u001b[3~");
      await flush();
      expect(app.lastFrame()).toContain("> a▌");
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual([]);
      app.unmount();
    });

    it("keeps only one active selection between the transcript and composer", async () => {
      const session = new FakeSession(baseView({
        entries: [{ id: "a", kind: "agent", title: "agent", text: "hello world" }],
      }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("abc");
      await flush();
      // Drag-select "hello" in the transcript.
      app.stdin.write("\u001b[<0;3;3M");
      app.stdin.write("\u001b[<32;7;3M");
      app.stdin.write("\u001b[<0;7;3m");
      await flush();

      // Starting a composer selection clears the transcript selection, so the
      // right-click copies composer text.
      app.stdin.write(shiftLeft);
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["c"]);

      // Typing clears the composer selection; the old transcript selection was
      // already cleared, so right-click now copies nothing.
      app.stdin.write("X");
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["c"]);

      // Starting a transcript selection clears the composer selection.
      app.stdin.write(shiftLeft);
      await flush();
      app.stdin.write("\u001b[<0;3;3M");
      app.stdin.write("\u001b[<32;7;3M");
      app.stdin.write("\u001b[<0;7;3m");
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["c", "hello"]);
      app.unmount();
    });
  });

  describe("browse mode keyboard text selection", () => {
    const shiftRight = "\u001b[1;2C";
    const rightClick = "\u001b[<2;10;10M";

    it("moves the caret, extends with Shift+Right, resets on entry switch and clears with Esc", async () => {
      const session = new FakeSession(baseView({
        entries: [
          { id: "u1", kind: "user", title: "user", text: "read it" },
          { id: "a1", kind: "agent", title: "agent", text: "done" },
        ],
      }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u0007"); // Ctrl+G enters browse mode on the first entry
      await flush();
      expect(app.lastFrame()).toContain("› > read it");

      // No selection yet: right-click is a no-op.
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual([]);

      // Plain Right moves the caret one grapheme; Shift+Right extends from it.
      app.stdin.write("\u001b[C");
      await flush();
      app.stdin.write(shiftRight);
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["e"]);

      // Switching entries resets the caret to the new entry's start.
      app.stdin.write("j");
      await flush();
      expect(app.lastFrame()).toContain("›   done");
      app.stdin.write(shiftRight);
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["e", "d"]);

      // Esc clears the selection and exits browse mode.
      app.stdin.write("\u001b");
      await flush();
      expect(app.lastFrame()).not.toContain("browse ·");
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["e", "d"]);
      app.unmount();
    });

    it("extends a selection left with Shift+Left", async () => {
      const session = new FakeSession(baseView({
        entries: [{ id: "a1", kind: "agent", title: "agent", text: "abc" }],
      }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u0007");
      await flush();
      app.stdin.write("\u001b[C"); // caret moves after "a"
      await flush();
      app.stdin.write("\u001b[1;2D"); // Shift+Left selects "a"
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["a"]);

      // Shrinking back to zero clears the active selection.
      app.stdin.write(shiftRight);
      await flush();
      app.stdin.write(rightClick);
      await flush();
      expect(session.copied).toEqual(["a"]);
      app.unmount();
    });
  });

  describe("tool focus and folding", () => {
    const toolEntries = (): TuiEntry[] => [
      {
        id: "tool-a",
        kind: "tool_call",
        title: "read_file",
        text: "",
        status: "ok",
        summary: "a.txt",
        details: ["- old", "+ new"],
        outputLines: ["hello"],
      },
      {
        id: "tool-b",
        kind: "tool_call",
        title: "list_files",
        text: "",
        status: "ok",
        summary: ".",
        outputLines: ["a.txt", "b.txt"],
      },
    ];

    it("enters focus with Ctrl+G, moves with j/k and arrows, and exits with Esc", async () => {
      const session = new FakeSession(baseView({ entries: toolEntries() }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u0007"); // Ctrl+G
      await flush();
      let frame = app.lastFrame() ?? "";
      expect(frame).toContain("browse · j/k · Enter fold · y copy · Y all · o open · c link · Esc");
      expect(frame).toContain("› ✓ Called read_file a.txt");

      app.stdin.write("j");
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).toContain("› ✓ Called list_files .");
      expect(frame).toContain("  ✓ Called read_file a.txt");

      app.stdin.write("j"); // wrap from last back to first
      await flush();
      expect(app.lastFrame()).toContain("› ✓ Called read_file a.txt");

      app.stdin.write("k"); // wrap from first back to last
      await flush();
      expect(app.lastFrame()).toContain("› ✓ Called list_files .");

      app.stdin.write("\u001b[B"); // down arrow == j
      await flush();
      expect(app.lastFrame()).toContain("› ✓ Called read_file a.txt");

      app.stdin.write("\u001b"); // Esc
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).not.toContain("browse ·");
      expect(frame).not.toContain("› ");
      expect(frame).toContain("Enter sends");
      app.unmount();
    });

    it("expands and collapses the focused tool with Enter", async () => {
      const session = new FakeSession(baseView({ entries: toolEntries() }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      // Folded by default: hidden details and outputs, disclosure suffix present.
      let frame = app.lastFrame() ?? "";
      expect(frame).toContain("▸ … 3 lines");
      expect(frame).not.toContain("    - old");

      app.stdin.write("\u0007"); // Ctrl+G -> focus first tool
      await flush();
      expect(app.lastFrame()).toContain("› ✓ Called read_file a.txt");

      app.stdin.write("\r"); // Enter -> expand
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).toContain("▾");
      expect(frame).toContain("    - old");
      expect(frame).toContain("    + new");
      expect(frame).toContain("    hello");

      app.stdin.write("\r"); // Enter -> collapse
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).not.toContain("    - old");
      expect(frame).toContain("▸ … 3 lines");
      app.unmount();
    });

    it("keeps the focus prefix as the only carrier without colour", () => {
      // The FakeSession view already renders without colour (no FORCE_COLOR), so
      // the `› ` prefix is the structural focus marker and the non-focused rows
      // carry the aligned blank prefix.
      const session = new FakeSession(baseView({
        entries: toolEntries(),
        toolFocus: { active: true, id: "tool-b" },
      }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      const frame = app.lastFrame() ?? "";
      expect(frame).toContain("› ✓ Called list_files .");
      expect(frame).toContain("  ✓ Called read_file a.txt");
      expect(frame).not.toContain("\u001b[");
      app.unmount();
    });

    it("browses non-tool entries with focus prefix and only folds tool calls", async () => {
      const session = new FakeSession(baseView({
        entries: [
          { id: "u1", kind: "user", title: "user", text: "read it" },
          { id: "r1", kind: "reasoning", title: "reasoning", text: "thinking…" },
          { id: "a1", kind: "agent", title: "agent", text: "done" },
          ...toolEntries(),
        ],
      }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u0007"); // Ctrl+G -> browse first entry (user)
      await flush();
      let frame = app.lastFrame() ?? "";
      expect(frame).toContain("› > read it");
      expect(frame).toContain("  ~ thinking…");
      expect(frame).toContain("  done");

      app.stdin.write("j"); // reasoning
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).toContain("› ~ thinking…");
      expect(frame).toContain("  > read it");

      app.stdin.write("\r"); // Enter on a non-tool entry does nothing
      await flush();
      expect(app.lastFrame()).toContain("› ~ thinking…");

      app.stdin.write("j"); // agent
      await flush();
      expect(app.lastFrame()).toContain("›   done");

      app.stdin.write("j"); // first tool
      await flush();
      expect(app.lastFrame()).toContain("› ✓ Called read_file a.txt");

      app.stdin.write("\r"); // Enter expands the tool
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).toContain("▾");
      expect(frame).toContain("    - old");

      app.stdin.write("q"); // unbound key is ignored in browse mode
      app.stdin.write("\u001b"); // Esc exits
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).not.toContain("browse ·");
      expect(frame).not.toContain("› ");
      app.unmount();
    });

    it("dispatches y, Shift+Y, o, and c in browse mode", async () => {
      const session = new FakeSession(baseView({ entries: toolEntries() }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("\u0007"); // Ctrl+G enters browse mode
      await flush();

      app.stdin.write("y");
      await flush();
      expect(session.browseActions).toEqual(["copy-entry"]);

      app.stdin.write("Y"); // Shift+Y
      await flush();
      expect(session.browseActions).toEqual(["copy-entry", "copy-all"]);

      app.stdin.write("o");
      await flush();
      expect(session.browseActions).toEqual(["copy-entry", "copy-all", "open-link"]);

      app.stdin.write("c");
      await flush();
      expect(session.browseActions).toEqual(["copy-entry", "copy-all", "open-link", "copy-link"]);
      app.unmount();
    });

    it("does not fold user, agent or reasoning entries", () => {
      const session = new FakeSession(baseView({
        entries: [
          { id: "u1", kind: "user", title: "user", text: "read it" },
          { id: "r1", kind: "reasoning", title: "reasoning", text: "thinking…" },
          ...toolEntries(),
          { id: "a1", kind: "agent", title: "agent", text: "done" },
        ],
      }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      const frame = app.lastFrame() ?? "";
      expect(frame).toContain("> read it");
      expect(frame).toContain("~ thinking…");
      expect(frame).toContain("  done");
      // Tools remain folded but the non-tool entries render unchanged.
      expect(frame).not.toContain("    - old");
      app.unmount();
    });

    it("does not enter focus while a modal owns the keyboard", async () => {
      const session = new FakeSession(baseView({ entries: toolEntries(), picker: { items: [], index: 0 } }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("\u0007"); // Ctrl+G while the resume picker is open
      await flush();
      expect(app.lastFrame()).toContain("resume · 0 thread(s)");
      expect(app.lastFrame()).not.toContain("› ");
      expect(session.view().toolFocus.active).toBe(false);
      app.unmount();
    });

    it("still dispatches slash commands and approvals alongside folding", async () => {
      const session = new FakeSession(baseView({ entries: toolEntries() }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/detach\r");
      await flush();
      expect(session.submissions).toEqual([]);

      session.requestApproval({
        approvalId: "a", toolName: "read_file", risk: "read", purpose: null,
        title: "approval · read_file (read)", target: null, argumentsHash: "sha256:x",
      });
      await flush();
      app.stdin.write("y");
      await flush();
      expect(session.decisions).toEqual(["approved"]);
      app.unmount();
    });
  });

  describe("time-driven cursor blink", () => {
    // The default test env forces FORCE_COLOR=0 (no colour), which degrades the
    // cursor to a steady block. These tests opt into colour to exercise the
    // blink, then restore the env so later tests stay colourless.
    const withColor = async (run: () => Promise<void>): Promise<void> => {
      const previous = process.env.FORCE_COLOR;
      const previousNoColor = process.env.NO_COLOR;
      process.env.FORCE_COLOR = "1";
      // NO_COLOR wins over FORCE_COLOR in theme.ts, and pnpm sets it when the
      // suite runs with piped output (git hooks), so it must be cleared too.
      delete process.env.NO_COLOR;
      try {
        await run();
      } finally {
        process.env.FORCE_COLOR = previous;
        if (previousNoColor === undefined) delete process.env.NO_COLOR;
        else process.env.NO_COLOR = previousNoColor;
      }
    };

    it("blinks by injected time, not by keystroke count", async () => {
      await withColor(async () => {
        const session = new FakeSession(baseView());
        const app = render(<TuiApp session={session} onExit={() => undefined} now={() => 0} />);
        app.stdin.write("a");
        await flush();
        app.stdin.write("b");
        await flush();
        app.stdin.write("c");
        await flush();
        // Three renders would flip a frame-counted glyph, but a fixed clock
        // keeps the block steady the whole time.
        expect(stripAnsi(app.lastFrame() ?? "")).toContain("> abc▌");
        app.unmount();
      });
    });

    it("hides the block when the injected clock is in the blank phase", async () => {
      await withColor(async () => {
        const session = new FakeSession(baseView());
        const app = render(<TuiApp session={session} onExit={() => undefined} now={() => CURSOR_BLINK_HALF_PERIOD_MS} />);
        app.stdin.write("x");
        await flush();
        const frame = stripAnsi(app.lastFrame() ?? "");
        expect(frame).toContain("> x");
        expect(frame).not.toContain("▌");
        app.unmount();
      });
    });

    it("keeps repainting an idle composer so the blink does not freeze", async () => {
      await withColor(async () => {
        const session = new FakeSession(baseView());
        const app = render(<TuiApp session={session} onExit={() => undefined} />);
        app.stdin.write("x");
        await flush();
        const first = stripAnsi(app.lastFrame() ?? "");
        await waitForFrame(() => stripAnsi(app.lastFrame() ?? "") !== first);
        const second = stripAnsi(app.lastFrame() ?? "");
        expect(first).toContain("> x");
        expect(second).toContain("> x");
        // The blink toggles block <-> blank, so exactly one of the two frames
        // shows the block glyph.
        expect([first, second].filter((frame) => frame.includes("▌"))).toHaveLength(1);
        app.unmount();
      });
    });
  });

  describe("approval bypass toggle", () => {
    it("toggles bypass with Shift+Tab and shows the warning indicator", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      expect(app.lastFrame()).not.toContain("bypass — approvals auto-approved");

      app.stdin.write("\u001b[Z"); // Shift+Tab
      await flush();
      expect(session.bypassToggles).toBe(1);
      expect(session.view().bypass).toBe(true);
      expect(app.lastFrame()).toContain("bypass — approvals auto-approved");
      expect(app.lastFrame()).toContain("! bypass ON — approvals auto-approved");

      app.stdin.write("\u001b[Z"); // Shift+Tab again
      await flush();
      expect(session.bypassToggles).toBe(2);
      expect(session.view().bypass).toBe(false);
      expect(app.lastFrame()).not.toContain("bypass — approvals auto-approved");
      expect(app.lastFrame()).toContain("! bypass OFF — approvals require confirmation");
      app.unmount();
    });

    it("Shift+Tab toggles bypass instead of completing a slash command, while plain Tab still completes", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/");
      await flush();
      expect(app.lastFrame()).toContain("> /model");

      app.stdin.write("\u001b[Z"); // Shift+Tab must not complete the highlighted command
      await flush();
      expect(session.bypassToggles).toBe(1);
      expect(session.view().bypass).toBe(true);
      expect(app.lastFrame()).toContain("> /");

      app.stdin.write("\t"); // plain Tab still completes
      await flush();
      expect(app.lastFrame()).toContain("> /model ▌");
      expect(session.submissions).toEqual([]);
      app.unmount();
    });
  });

  describe("permissions picker", () => {
    it("opens with /permissions, highlights the current tier and closes with Esc", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/permissions\r");
      await flush();
      let frame = app.lastFrame() ?? "";
      expect(frame).toContain("permissions · 2 tier(s)");
      expect(frame).toContain("> Ask for approval — risky tools queue for confirmation");
      expect(frame).toContain("  Bypass approvals — auto-approve every approval request");
      expect(frame).toContain("permissions · Enter selects");
      expect(session.submissions).toEqual([]);

      app.stdin.write("\u001b");
      await flush();
      frame = app.lastFrame() ?? "";
      expect(frame).not.toContain("permissions · 2 tier(s)");
      expect(frame).toContain("Enter sends");
      app.unmount();
    });

    it("moves with j/k and selects Bypass approvals with Enter, sharing the bypass state", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/permissions\r");
      await flush();
      expect(app.lastFrame()).toContain("> Ask for approval");

      app.stdin.write("j");
      await flush();
      expect(app.lastFrame()).toContain("> Bypass approvals");

      app.stdin.write("\r");
      await flush();
      expect(session.view().bypass).toBe(true);
      expect(app.lastFrame()).toContain("bypass — approvals auto-approved");
      expect(app.lastFrame()).toContain("! bypass ON — approvals auto-approved");
      expect(app.lastFrame()).not.toContain("permissions · 2 tier(s)");

      // Reopening highlights the now-active bypass tier.
      app.stdin.write("/permissions\r");
      await flush();
      expect(app.lastFrame()).toContain("> Bypass approvals");
      app.unmount();
    });

    it("selects Ask for approval to switch bypass back off", async () => {
      const session = new FakeSession(baseView({ bypass: true }));
      const app = render(<TuiApp session={session} onExit={() => undefined} />);

      app.stdin.write("/permissions\r");
      await flush();
      expect(app.lastFrame()).toContain("> Bypass approvals");

      app.stdin.write("k");
      await flush();
      app.stdin.write("\r");
      await flush();
      expect(session.view().bypass).toBe(false);
      expect(app.lastFrame()).toContain("! bypass OFF — approvals require confirmation");
      expect(app.lastFrame()).not.toContain("bypass — approvals auto-approved");
      app.unmount();
    });

    it("explains /permissions with arguments instead of opening it", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("/permissions now\r");
      await flush();
      expect(app.lastFrame()).toContain("! Usage: /permissions");
      expect(app.lastFrame()).not.toContain("permissions · 2 tier(s)");
      app.unmount();
    });
  });

  describe("update hint and /update", () => {
    const update = {
      currentVersion: "1.0.0",
      latestVersion: "1.4.0",
      tag: "latest" as const,
      installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
    };

    it("dispatches /update and reports the result notice", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("/update\r");
      await flush();
      expect(session.updateRuns).toBe(1);
      expect(session.submissions).toEqual([]);
      expect(app.lastFrame()).toContain(COMPOSER_PLACEHOLDER_IDLE);
      expect(app.lastFrame()).toContain("! Updated to 9.9.9 — restart nexora to use it");
      app.unmount();
    });

    it("rejects /update with arguments and keeps the input", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("/update now\r");
      await flush();
      expect(session.updateRuns).toBe(0);
      expect(app.lastFrame()).toContain("! Usage: /update");
      expect(app.lastFrame()).toContain("> /update now▌");
      app.unmount();
    });

    it("ignores /update while a modal owns the keyboard", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("/permissions\r");
      await flush();
      expect(app.lastFrame()).toContain("permissions · 2 tier(s)");
      app.stdin.write("/update\r");
      await flush();
      expect(session.updateRuns).toBe(0);
      expect(app.lastFrame()).not.toContain("Updated to 9.9.9");
      app.unmount();
    });

    it("shows the bottom update hint with the version and update commands", async () => {
      const { instance, stdout } = renderTerminal(baseView({ updateAvailable: update }), 160);
      await flush();
      const frame = stripAnsi(stdout.frames.at(-1) ?? "");
      expect(frame).toContain("New version 1.4.0 available");
      expect(frame).toContain("/update");
      expect(frame).toContain("nexora update");
      expect(frame).toContain("npm install -g @nexora-codeworks/nexora-code@latest");
      expect(frame).not.toContain("! New version");
      const lines = frame.split("\n");
      const statusLine = lines.find((line) => line.includes("Enter sends"));
      expect(statusLine).toBeDefined();
      expect(statusLine).not.toContain("New version");
      expect(lines.find((line) => line.includes("New version"))).toContain("New version 1.4.0 available");
      for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(160);
      instance.unmount();
    });

    it("appears when the background check result arrives and repaints", async () => {
      const session = new FakeSession(baseView());
      const app = render(<TuiApp session={session} onExit={() => undefined} columns={160} />);
      expect(app.lastFrame()).not.toContain("New version");
      session.setUpdateAvailable(update);
      await flush();
      const frame = app.lastFrame() ?? "";
      expect(frame).toContain("New version 1.4.0 available");
      expect(frame).toContain("/update");
      app.unmount();
    });

    it("truncates the update hint on a narrow terminal", async () => {
      const { instance, stdout } = renderTerminal(baseView({ updateAvailable: update }), 40);
      await flush();
      const frame = stripAnsi(stdout.frames.at(-1) ?? "");
      const updateLine = frame.split("\n").find((line) => line.includes("New version"));
      expect(updateLine).toBeDefined();
      expect(displayWidth(updateLine!)).toBeLessThanOrEqual(40);
      expect(updateLine!.endsWith("…")).toBe(true);
      instance.unmount();
    });

    it("keeps Ctrl+C interrupts visible and working while running with an update available", async () => {
      const session = new FakeSession(baseView({ running: true, status: "sampling", updateAvailable: update }));
      const app = render(<TuiApp session={session} onExit={() => undefined} columns={100} />);
      const frame = app.lastFrame() ?? "";
      expect(frame).toContain("Ctrl+C interrupts");
      app.stdin.write("\u0003");
      await flush();
      expect(session.interrupts).toBe(1);
      app.unmount();
    });
  });
});
