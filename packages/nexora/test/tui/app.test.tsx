import { setImmediate as waitForImmediate } from "node:timers/promises";

import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";

import { TuiApp, type TuiSessionPort } from "../../src/tui/app.js";
import type { TuiSessionView } from "../../src/tui/session.js";
import type { TuiEntry } from "../../src/tui/transcript.js";

function baseView(overrides: Partial<TuiSessionView> = {}): TuiSessionView {
  return {
    threadId: "thread-tui-1",
    status: "idle",
    running: false,
    entries: [],
    notice: null,
    projection: true,
    durabilityVerified: false,
    ...overrides,
  };
}

class FakeSession implements TuiSessionPort {
  #view: TuiSessionView;
  readonly #listeners = new Set<() => void>();
  readonly submissions: string[] = [];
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
          { id: "call-1", kind: "tool_call", title: "read_file", text: "#0 call-1" },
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
    expect(frame).toContain("$ read_file #0 call-1");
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
    await waitForImmediate();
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
    await waitForImmediate();
    expect(app.lastFrame()).toContain("> hello");
    expect(session.submissions).toEqual([]);

    app.stdin.write("\r");
    await waitForImmediate();
    expect(session.submissions).toEqual(["hello"]);
    expect(app.lastFrame()).toContain("running · Ctrl+C interrupts");
    expect(app.lastFrame()).toContain("> hello");
    expect(app.lastFrame()).toContain("status: sampling");

    app.stdin.write("\u0003");
    await waitForImmediate();
    expect(session.interrupts).toBe(1);
    expect(app.lastFrame()).toContain("! Interrupt requested");
    expect(exits).toEqual([]);

    app.stdin.write("\u0003");
    await waitForImmediate();
    expect(exits).toEqual([130]);
  });
});
