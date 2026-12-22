import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";

import { ImageFileError } from "../../src/adapters/images/node-image-file-reader.js";
import { AgentClient } from "../../src/application/client/agent-client.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { threadId } from "../../src/domain/model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../src/ports/model-provider.js";
import { TuiApp, type TuiSessionPort } from "../../src/tui/app.js";
import { TuiSession, type TuiSessionView } from "../../src/tui/session.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { PNG_IMAGE } from "../fixtures/image-input-fixture.js";

/** Ink throttles its output, so frames need a real timer flush, not a microtask. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

const down = "\u001b[B";
const up = "\u001b[A";
const escape = "\u001b";
const tab = "\t";
const enter = "\r";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-app-mention-"));
  roots.push(root);
  return root;
}

function writeFile(root: string, relativePath: string, content: string | Buffer = "x"): void {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function baseUsage(): TuiSessionView["usage"] {
  return {
    modelName: "scripted-chat",
    estimatedTokens: null,
    availableTokens: null,
    compactAtRatio: null,
    compaction: null,
    exact: null,
  };
}

function baseView(overrides: Partial<TuiSessionView> = {}): TuiSessionView {
  return {
    threadId: "thread-mention-1",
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

/** Minimal session double; the real attach validation lives in TuiSession tests below. */
class MentionFakeSession implements TuiSessionPort {
  #view = baseView();
  readonly #listeners = new Set<() => void>();
  readonly submissions: string[] = [];
  readonly attached: string[] = [];
  readonly notices: string[] = [];
  readonly historyEntries: string[] = [];
  constructor(private readonly root: string) {}

  inputHistoryEntries(): readonly string[] {
    return [...this.historyEntries];
  }

  mentionRoot(): string {
    return this.root;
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
  }

  interrupt(): void {}
  approve(): void {}
  deny(): void {}
  openPicker(): void {}
  movePicker(): boolean { return false; }
  closePicker(): void {}
  confirmPicker(): void {}
  close(): void {}

  attachImages(paths: readonly string[]): boolean {
    this.attached.push(...paths);
    this.#view = {
      ...this.#view,
      attachments: [...this.#view.attachments, ...paths.map((file) => path.basename(file))],
    };
    this.#notify();
    return true;
  }

  notify(message: string): void {
    this.notices.push(message);
    this.#view = { ...this.#view, notice: { text: message, tone: "warning" } };
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}

function projectRoot(): string {
  const root = tempRoot();
  writeFile(root, "assets/cat.png", PNG_IMAGE);
  writeFile(root, "docs/readme.md", "# docs");
  writeFile(root, "src/app.ts", "export const app = 1;");
  writeFile(root, "src/lib/util.ts", "export const util = 1;");
  writeFile(root, ".git/config", "[core]");
  writeFile(root, "node_modules/pkg/index.js", "module.exports = 1;");
  return root;
}

describe("composer @ mention picker", () => {
  it("opens on @, lists project files, skips ignored dirs and filters by query in real time", async () => {
    const root = projectRoot();
    const session = new MentionFakeSession(root);
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("@");
    await flush();
    let frame = app.lastFrame() ?? "";
    expect(frame).toContain("@assets/cat.png");
    expect(frame).toContain("Enter attach/insert");
    expect(frame).not.toContain(".git/config");
    expect(frame).not.toContain("node_modules/pkg");

    app.stdin.write("app");
    await flush();
    frame = app.lastFrame() ?? "";
    expect(frame).toContain("@src/app.ts");
    expect(frame).not.toContain("@docs/readme.md");
    expect(frame).toContain("> @src/app.ts");
    app.unmount();
  });

  it("inserts @path for a non-image file on Enter and sends it after the picker closes", async () => {
    const root = projectRoot();
    const session = new MentionFakeSession(root);
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("@app");
    await flush();
    app.stdin.write(enter);
    await flush();
    let frame = app.lastFrame() ?? "";
    expect(frame).not.toContain("Enter attach/insert");
    expect(frame).toContain("@src/app.ts");

    app.stdin.write(enter);
    await flush();
    expect(session.submissions).toEqual(["@src/app.ts"]);
    expect(session.attached).toEqual([]);
    app.unmount();
  });

  it("moves the highlight with arrows and completes on Tab", async () => {
    const root = projectRoot();
    const session = new MentionFakeSession(root);
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("@src/");
    await flush();
    app.stdin.write(down);
    await flush();
    expect(app.lastFrame()).toContain("> @src/lib/util.ts");
    app.stdin.write(up);
    await flush();
    expect(app.lastFrame()).toContain("> @src/app.ts");
    app.stdin.write(down);
    await flush();
    app.stdin.write(tab);
    await flush();
    app.stdin.write(enter);
    await flush();
    expect(session.submissions).toEqual(["@src/lib/util.ts"]);
    app.unmount();
  });

  it("keeps mention Tab completion and hides history ghosts while the mention picker is open", async () => {
    const root = projectRoot();
    const session = new MentionFakeSession(root);
    session.historyEntries.push("@src/app.ts extra history suffix");
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("@src/");
    await flush();
    let frame = app.lastFrame() ?? "";
    expect(frame).toContain("Enter attach/insert");
    expect(frame).not.toContain("extra history suffix");
    expect(frame).not.toContain("@src/▌app.ts");

    app.stdin.write(tab);
    await flush();
    frame = app.lastFrame() ?? "";
    expect(frame).toContain("> @src/app.ts");
    expect(frame).not.toContain("> @src/app.ts extra");
    expect(session.attached).toEqual([]);

    app.stdin.write(enter);
    await flush();
    expect(session.submissions).toEqual(["@src/app.ts"]);
    app.unmount();
  });

  it("cancels the picker with Escape and keeps the typed draft", async () => {
    const root = projectRoot();
    const session = new MentionFakeSession(root);
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("@app");
    await flush();
    expect(app.lastFrame()).toContain("Enter attach/insert");
    app.stdin.write(escape);
    await flush();
    const frame = app.lastFrame() ?? "";
    expect(frame).not.toContain("Enter attach/insert");
    expect(frame).toContain("> @app");

    app.stdin.write(enter);
    await flush();
    expect(session.submissions).toEqual(["@app"]);
    app.unmount();
  });

  it("attaches a selected image and removes the @query token", async () => {
    const root = projectRoot();
    const session = new MentionFakeSession(root);
    const app = render(<TuiApp session={session} onExit={() => undefined} />);

    app.stdin.write("@cat");
    await flush();
    app.stdin.write(enter);
    await flush();
    expect(session.attached).toEqual([path.join(root, "assets/cat.png")]);
    const frame = app.lastFrame() ?? "";
    expect(frame).not.toContain("Enter attach/insert");
    expect(frame).not.toContain("@cat");
    expect(frame).toContain("attachments: 1 image(s) · cat.png");
    expect(session.submissions).toEqual([]);
    app.unmount();
  });

  it("does not open for emails, decorated mentions or drafts that start with slash", async () => {
    const root = projectRoot();
    for (const draft of ["user@example.com", "(@app", "a,@b", "/model @app"]) {
      const session = new MentionFakeSession(root);
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write(draft);
      await flush();
      expect(app.lastFrame() ?? "", draft).not.toContain("Enter attach/insert");
      app.unmount();
    }

    const session = new MentionFakeSession(root);
    const app = render(<TuiApp session={session} onExit={() => undefined} />);
    app.stdin.write("/");
    await flush();
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain("> /model");
    expect(frame).not.toContain("Enter attach/insert");
    app.stdin.write("@app");
    await flush();
    expect(app.lastFrame() ?? "").not.toContain("Enter attach/insert");
    app.unmount();
  });
});

describe("@ mention picker with real TuiSession attach validation", () => {
  function provider(imageInput: boolean): ModelProvider {
    const model: ResolvedModel = {
      provider: "scripted",
      model: imageInput ? "tui-image" : "tui-text",
      capabilities: {
        toolCalls: false,
        parallelToolCalls: false,
        reasoningSummaries: false,
        providerOpaqueState: false,
        structuredOutput: false,
        imageInput,
      },
      opaqueStateCompatibilityKey: null,
    };
    return {
      id: "scripted",
      async resolveModel() {
        return model;
      },
      sample(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "response.started", responseId: "response-mention", requestId: "request-mention" } satisfies ModelStreamEvent;
            yield { type: "output_text.done", providerItemId: "text-mention", text: "done" } satisfies ModelStreamEvent;
            yield { type: "response.completed", responseId: "response-mention" } satisfies ModelStreamEvent;
          },
        };
      },
    };
  }

  async function openMentionSession(
    project: string,
    options: {
      readonly imageInput: boolean;
      readonly readImages?: (paths: readonly string[]) => readonly { readonly content: Uint8Array }[];
    },
  ): Promise<TuiSession> {
    const stateRoot = tempRoot();
    const imageInput = options.imageInput;
    const client = await AgentClient.open({
      stateRoot,
      threadId: threadId("thread-tui-mention"),
      workspaceRoot: project,
      provider: provider(imageInput),
      tools: new ToolRegistry(),
      modelName: imageInput ? "tui-image" : "tui-text",
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "tui-mention",
    });
    return new TuiSession(client, {
      projection: false,
      mentionRoot: project,
      ...(options.readImages ? { readImages: options.readImages } : {}),
    });
  }

  it("attaches the selected image through the fake reader", async () => {
    const project = projectRoot();
    const seen: string[] = [];
    const session = await openMentionSession(project, {
      imageInput: true,
      readImages: (paths) => {
        seen.push(...paths);
        return paths.map(() => ({ content: new Uint8Array(PNG_IMAGE) }));
      },
    });
    try {
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("@cat");
      await flush();
      app.stdin.write(enter);
      await flush();
      expect(seen).toEqual([path.join(project, "assets/cat.png")]);
      expect(session.view().attachments).toEqual(["cat.png"]);
      expect(app.lastFrame() ?? "").toContain("attachments: 1 image(s) · cat.png");
      app.unmount();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("shows the /attach model gate notice when the model rejects images", async () => {
    const project = projectRoot();
    let reads = 0;
    const session = await openMentionSession(project, {
      imageInput: false,
      readImages: () => {
        reads += 1;
        return [{ content: new Uint8Array(PNG_IMAGE) }];
      },
    });
    try {
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("@cat");
      await flush();
      app.stdin.write(enter);
      await flush();
      expect(reads).toBe(0);
      expect(session.view().attachments).toEqual([]);
      expect(session.view().notice).toEqual({ text: "The selected model does not accept images", tone: "warning" });
      expect(app.lastFrame() ?? "").toContain("! The selected model does not accept images");
      app.unmount();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("shows the /attach count and total-size limit notices", async () => {
    const project = projectRoot();
    let mode: "ok" | "count" | "total" = "ok";
    const session = await openMentionSession(project, {
      imageInput: true,
      readImages: (paths) => {
        if (mode === "count" || paths.length > 4) throw new ImageFileError("image_file_count_exceeded");
        if (mode === "total") throw new ImageFileError("image_file_total_bytes_exceeded");
        return paths.map(() => ({ content: new Uint8Array(PNG_IMAGE) }));
      },
    });
    try {
      expect(session.attachImages(["a.png", "b.png", "c.png", "d.png"])).toBe(true);
      mode = "count";
      const app = render(<TuiApp session={session} onExit={() => undefined} />);
      app.stdin.write("@cat");
      await flush();
      app.stdin.write(enter);
      await flush();
      expect(session.view().attachments).toEqual(["a.png", "b.png", "c.png", "d.png"]);
      expect(session.view().notice).toEqual({ text: "At most 4 images per Turn", tone: "danger" });
      expect(app.lastFrame() ?? "").toContain("! At most 4 images per Turn");
      app.unmount();

      const totalProject = projectRoot();
      const totalSession = await openMentionSession(totalProject, {
        imageInput: true,
        readImages: () => {
          throw new ImageFileError("image_file_total_bytes_exceeded");
        },
      });
      try {
        const second = render(<TuiApp session={totalSession} onExit={() => undefined} />);
        second.stdin.write("@cat");
        await flush();
        second.stdin.write(enter);
        await flush();
        expect(totalSession.view().attachments).toEqual([]);
        expect(totalSession.view().notice).toEqual({ text: "Images exceed the per-Turn size limit", tone: "danger" });
        expect(second.lastFrame() ?? "").toContain("! Images exceed the per-Turn size limit");
        second.unmount();
      } finally {
        await totalSession.close();
      }
    } finally {
      await session.close();
    }
  }, 30_000);
});
