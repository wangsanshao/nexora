import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";

import { TuiApp, type TuiSessionPort } from "../../src/tui/app.js";
import type { TuiSessionView } from "../../src/tui/session.js";
import type { TuiApprovalRequest } from "../../src/tui/approval-controller.js";
import type { TuiThreadSummary } from "../../src/tui/catalog.js";
import type { TuiEntry } from "../../src/tui/transcript.js";
import { threadId } from "../../src/domain/model.js";

/** Ink throttles its output, so frames need a real timer flush, not a microtask. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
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
    projection: true,
    durabilityVerified: false,
    ...overrides,
  };
}

class FakeSession implements TuiSessionPort {
  #view: TuiSessionView;
  readonly #listeners = new Set<() => void>();
  readonly submissions: string[] = [];
  readonly decisions: string[] = [];
  readonly picked: string[] = [];
  readonly threadItems: TuiThreadSummary[] = [
    { threadId: threadId("thread-a"), lifecycle: "active", updatedAtMs: Date.UTC(2026, 9, 30, 10, 15), activeTurnId: null },
    { threadId: threadId("thread-b"), lifecycle: "archived", updatedAtMs: Date.UTC(2026, 9, 29, 8, 5), activeTurnId: null },
  ];
  interrupts = 0;
  closed = false;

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
    this.#view = { ...this.#view, running: false, status: "interrupted", notice: "Interrupt requested" };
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

  close(): void {
    this.closed = true;
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}

describe("TuiApp", () => {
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
            text: "#0 call-1",
            details: ["src/a.ts", "- world", "+ nexora"],
          },
          { id: "out-1", kind: "tool_output", title: "ok", text: "call-1" },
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
    expect(frame).toContain("$ apply_patch #0 call-1");
    expect(frame).toContain("    src/a.ts");
    expect(frame).toContain("    - world");
    expect(frame).toContain("    + nexora");
    expect(frame).toContain("= ok call-1");
    expect(frame).toContain("  streaming…");
    expect(frame).toContain("ready · Enter sends");
    expect(frame).toContain("status: completed · projection: on · durability: unverified");
    expect(frame).toContain("OS isolation: unavailable");
    expect(frame).not.toContain("\u001b[");
    app.unmount();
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
    expect(app.lastFrame()).toContain("running · Ctrl+C interrupts");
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
    expect(app.lastFrame()).toContain("ready · Enter sends · Ctrl+R resume");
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
});
