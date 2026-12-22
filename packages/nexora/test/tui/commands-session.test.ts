import { mkdirSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createFileCommandRuntime } from "../../src/adapters/commands/file-command-runtime.js";
import type { CommandRuntime } from "../../src/application/commands/invoke.js";
import { AgentClient } from "../../src/application/client/agent-client.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { threadId } from "../../src/domain/model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "../../src/ports/model-provider.js";
import { createScriptedChatProvider } from "../../src/cli/scripted-chat-provider.js";
import { buildHelpLines } from "../../src/tui/help.js";
import { TuiSession } from "../../src/tui/session.js";
import { buildSlashTable, builtinSlashNames, slashSuggestions } from "../../src/tui/slash-commands.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import {
  cleanupCommandHomes,
  installCodexPromptSamples,
  makeCommandHome,
  putCommandFile,
  readCodexPromptSample,
} from "../fixtures/command-home.js";

afterEach(cleanupCommandHomes);

const builtin = builtinSlashNames.map((name) => name.slice(1));
const sampleNames = ["opsx-apply", "opsx-archive", "opsx-explore", "opsx-propose"];

/** What the model is actually sent: the user messages of every request, in order. */
function recordingProvider(sent: string[]): ModelProvider {
  const inner = createScriptedChatProvider();
  return {
    id: inner.id,
    resolveModel: (requested) => inner.resolveModel(requested),
    sample(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent> {
      const last = [...request.input].reverse().find((item) => item.type === "user_message");
      if (last?.type === "user_message") sent.push(last.text);
      return inner.sample(request, signal);
    },
  };
}

async function openSession(fixture: ReturnType<typeof makeCommandHome>, options: { codexPrompts?: boolean; runtime?: CommandRuntime } = {}) {
  const sent: string[] = [];
  const stateRoot = path.join(fixture.root, "state");
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const provider = recordingProvider(sent);
  const client = await AgentClient.open({
    stateRoot,
    threadId: threadId("thread-samples"),
    workspaceRoot: fixture.root,
    provider,
    tools: new ToolRegistry(),
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "samples",
    resolveModelProvider: async () => provider,
  });
  const runtime = options.runtime ?? createFileCommandRuntime({
    homeDirectory: fixture.home,
    codexPrompts: options.codexPrompts ?? true,
    builtinNames: builtin,
  });
  const session = new TuiSession(client, { projection: false, commands: runtime, codexPrompts: options.codexPrompts ?? true });
  return { session, client, runtime, sent };
}

/**
 * Waits for the Turn to finish. `view().running` is false in the moment before a
 * submitted Turn exists, so the model must also have received `turns` messages.
 */
async function idle(session: TuiSession, sent: readonly string[], turns: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      if (sent.length >= turns) {
        const view = session.view();
        if (!view.running && view.status === "completed") return;
      }
    } catch {
      // The actor is mid-commit; look again.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the Turn did not finish");
}

/** The sample file as the template sees it: frontmatter gone, edges trimmed. */
function sampleBody(name: string): string {
  const text = readCodexPromptSample(`${name}.md`).replace(/\r\n/gu, "\n");
  const close = text.indexOf("\n---\n", 4);
  return text.slice(close + 5).replace(/^\s+/u, "").trimEnd();
}

describe("the four ~/.codex/prompts samples", () => {
  it("are discovered as Codex-layer commands with their descriptions and no argument hint", () => {
    const fixture = makeCommandHome();
    expect(installCodexPromptSamples(fixture.compat)).toEqual(sampleNames.map((name) => `${name}.md`));
    const runtime = createFileCommandRuntime({ homeDirectory: fixture.home, codexPrompts: true, builtinNames: builtin });
    const catalog = runtime.catalog();
    expect(catalog.commands.map((command) => [command.layer, command.name])).toEqual(sampleNames.map((name) => ["compat", name]));
    expect(catalog.diagnostics).toEqual([]);
    for (const command of catalog.commands) {
      // The files say `argument-hint: command arguments`, a generator placeholder, not a hint.
      expect(command.argumentHint, command.name).toBeUndefined();
      expect(command.description.length, command.name).toBeGreaterThan(10);
      expect(command.usesPlaceholders, command.name).toBe(false);
      expect(command.ignoredKeys, command.name).toEqual([]);
    }
    expect(catalog.commands.find((command) => command.name === "opsx-propose")?.description)
      .toBe("Propose a new change - create it and generate all artifacts in one step");
  });

  it("show up as completion candidates with a [codex] tag and no argument-hint text", () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    const runtime = createFileCommandRuntime({ homeDirectory: fixture.home, codexPrompts: true, builtinNames: builtin });
    const table = buildSlashTable(runtime.catalog());
    const candidates = slashSuggestions("/opsx", table);
    expect(candidates.map((command) => command.name)).toEqual(sampleNames.map((name) => `/${name}`));
    for (const command of candidates) {
      expect(command.source).toBe("compat");
      expect(command.argumentHint).toBeUndefined();
    }
    expect(slashSuggestions("/opsx-pro", table).map((command) => command.name)).toEqual(["/opsx-propose"]);
  });

  it("are not read at all when commands.codexPrompts is false", () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    const runtime = createFileCommandRuntime({ homeDirectory: fixture.home, codexPrompts: false, builtinNames: builtin });
    expect(runtime.catalog().commands).toEqual([]);
    expect(runtime.invoke("/opsx-propose x")).toEqual({ ok: false, code: "command_not_found" });
    const help = buildHelpLines({ catalog: runtime.catalog(), codexPrompts: false }).join("\n");
    expect(help).toContain("~/.codex/prompts is not read (commands.codexPrompts is false)");
  });

  it("are invoked, and the model receives the sample text followed by the arguments", async () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    const { session, client, sent } = await openSession(fixture);
    try {
      expect(session.runCommand("/opsx-propose add dark mode")).toBe("sent");
      await idle(session, sent, 1);
      const expected = `${sampleBody("opsx-propose")}\n\nARGUMENTS: add dark mode`;
      expect(sent).toEqual([expected]);
      // None of the sample files has a `$`, so the arguments can only have been appended.
      expect(sampleBody("opsx-propose")).not.toContain("$");
      const stored = client.snapshot()?.modelItems.find((item) => item.type === "user_message");
      expect(stored?.text).toBe(expected);
      expect(session.view().notice?.text).toMatch(/^\/opsx-propose expanded \d+\.\d KiB$/u);
      expect(session.view().status).toBe("completed");
    } finally {
      await session.close();
    }
  }, 30_000);

  it("send each sample unchanged when given no arguments, and keep quotes in the arguments they get", async () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    const { session, sent } = await openSession(fixture);
    try {
      for (const [index, name] of sampleNames.entries()) {
        expect(session.runCommand(`/${name}`)).toBe("sent");
        await idle(session, sent, index + 1);
        expect(sent.at(-1), name).toBe(sampleBody(name));
      }
      expect(session.runCommand("/opsx-explore \"two words\" 'x' \\$1 $2")).toBe("sent");
      await idle(session, sent, sampleNames.length + 1);
      expect(sent.at(-1)).toBe(`${sampleBody("opsx-explore")}\n\nARGUMENTS: "two words" 'x' \\$1 $2`);
    } finally {
      await session.close();
    }
  }, 60_000);

  it("are not mistaken for each other by the `opsx:` spelling used inside their text", () => {
    const fixture = makeCommandHome();
    installCodexPromptSamples(fixture.compat);
    const runtime = createFileCommandRuntime({ homeDirectory: fixture.home, codexPrompts: true, builtinNames: builtin });
    // The files talk about /opsx:propose; nothing maps that to the file name opsx-propose.
    expect(runtime.invoke("/opsx:propose x")).toEqual({ ok: false, code: "command_not_found" });
  });
});

describe("running a command from the session", () => {
  it("refuses bad arguments without starting a Turn", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "greet.md", "Hello $1");
    const { session, client, sent } = await openSession(fixture);
    try {
      expect(session.runCommand("/greet \"unterminated")).toBe("rejected");
      expect(session.view().notice?.text).toBe("Command not run: command_args_unterminated_quote");
      expect(session.runCommand(`/greet ${"a".repeat(9_000)}`)).toBe("rejected");
      expect(session.view().notice?.text).toBe("Command not run: command_args_too_large");
      expect(client.snapshot()?.turns ?? []).toHaveLength(0);
      expect(sent).toEqual([]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports an expansion over the limit instead of truncating it", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "huge.md", "x".repeat(30_000));
    const { session, sent } = await openSession(fixture);
    try {
      // 31 KB of template plus 8 KB of arguments five times over is 71 KB, past the 64 KiB limit.
      putCommandFile(fixture.user, "twice.md", `${"y".repeat(31_000)} ${"$ARGUMENTS ".repeat(5)}`);
      session.refreshCommands();
      expect(session.runCommand(`/twice ${"z".repeat(8_000)}`)).toBe("rejected");
      expect(session.view().notice?.text).toBe("Command not run: command_expansion_too_large");
      expect(sent).toEqual([]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("says a command is unknown without sending anything, and leaves paths alone", async () => {
    const fixture = makeCommandHome();
    const { session, sent } = await openSession(fixture);
    try {
      expect(session.runCommand("/nosuch x")).toBe("unknown");
      expect(session.runCommand("/usr/bin/env x")).toBe("unknown");
      expect(session.runCommand("not a command")).toBe("unknown");
      expect(sent).toEqual([]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("refuses to start a command while a Turn is running", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "one.md", "First");
    const { session, sent } = await openSession(fixture);
    try {
      expect(session.runCommand("/one")).toBe("sent");
      expect(session.runCommand("/one")).toBe("rejected");
      expect(session.view().notice?.text).toBe("A Turn is already running");
      await idle(session, sent, 1);
      expect(sent).toEqual(["First"]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("notes empty placeholders and unused arguments next to the expansion size", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "two.md", "A=$1 B=$2");
    const { session, sent } = await openSession(fixture);
    try {
      expect(session.runCommand("/two only")).toBe("sent");
      expect(session.view().notice?.text).toBe("/two expanded 9 B · 1 empty placeholder");
      await idle(session, sent, 1);
      expect(session.runCommand("/two a b c d")).toBe("sent");
      expect(session.view().notice?.text).toBe("/two expanded 7 B · 2 unused arguments");
      await idle(session, sent, 2);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("builds the help panel from the catalog, naming shadowed and skipped files without paths", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "model.md", "Shadowed by the built-in");
    putCommandFile(fixture.user, "same.md", "Wins");
    putCommandFile(fixture.compat, "same.md", "Loses");
    putCommandFile(fixture.user, "Bad Name.md", "x");
    putCommandFile(fixture.user, "review.md", "---\ndescription: Review it\nallowed-tools: Bash(*)\nargument-hint: [pr]\n---\nBody");
    const { session } = await openSession(fixture);
    try {
      session.openHelp();
      const lines = session.view().help ?? [];
      const text = lines.join("\n");
      expect(lines[0]).toBe("Commands");
      expect(text).toMatch(/\/model\s+switch the model/u);
      expect(text).toMatch(/\/update\s+check for and install the latest version/u);
      expect(text).toMatch(/\/image\s+attach an image: \/image <path>/u);
      expect(text).toMatch(/\/commands\s+pick a custom command to insert/u);
      expect(text).not.toContain("/mention");
      expect(text).toMatch(/\/review \[pr\]\s+\[user\] Review it/u);
      expect(text).toMatch(/\/same\s+\[user\]/u);
      expect(text).toContain("/model [user] hidden by built-in");
      expect(text).toContain("/same [codex] hidden by user");
      expect(text).toContain("user: skipped: name is not lower-case");
      expect(text).toContain("1 command carry frontmatter keys that are ignored");
      expect(text).toContain("~/.codex/prompts is read");
      expect(text).not.toContain(fixture.home);
      expect(lines.length).toBeLessThanOrEqual(40);
      session.closeHelp();
      expect(session.view().help).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("the /commands picker", () => {
  it("refreshes the runtime and lists usable commands in catalog order with hints and sources", async () => {
    const fixture = makeCommandHome();
    putCommandFile(fixture.user, "review.md", "---\ndescription: Review the branch\nargument-hint: [pr]\n---\nReview $1");
    putCommandFile(fixture.compat, "opsx-apply.md", "---\ndescription: Implement a change\n---\nApply");
    const base = createFileCommandRuntime({ homeDirectory: fixture.home, codexPrompts: true, builtinNames: builtin });
    let refreshes = 0;
    const runtime: CommandRuntime = {
      catalog: () => base.catalog(),
      refresh: () => {
        refreshes += 1;
        return base.refresh();
      },
      invoke: (text) => base.invoke(text),
      read: (name) => base.read(name),
    };
    const { session, client, sent } = await openSession(fixture, { runtime });
    try {
      expect(session.view().commandPicker).toBeNull();
      expect(session.openCommandPicker()).toBe(true);
      expect(refreshes).toBe(1);
      expect(session.view().commandPicker).toEqual({
        items: [
          { name: "opsx-apply", description: "Implement a change", source: "compat" },
          { name: "review", description: "Review the branch", source: "user", argumentHint: "[pr]" },
        ],
        index: 0,
      });
      expect(session.view().notice).toBeNull();

      expect(session.moveCommandPicker(-1)).toBe(true);
      expect(session.view().commandPicker?.index).toBe(0);
      expect(session.moveCommandPicker(5)).toBe(true);
      expect(session.view().commandPicker?.index).toBe(1);

      expect(session.confirmCommandPicker()).toBe("review");
      expect(session.view().commandPicker).toBeNull();
      expect(session.confirmCommandPicker()).toBeNull();
      // Confirming only returns the name: nothing is submitted or expanded.
      expect(sent).toEqual([]);
      expect(client.snapshot()?.turns ?? []).toHaveLength(0);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens an empty picker when the catalog has no commands and closes it", async () => {
    const fixture = makeCommandHome();
    const { session, client, sent } = await openSession(fixture);
    try {
      expect(session.openCommandPicker()).toBe(true);
      expect(session.view().commandPicker).toEqual({ items: [], index: 0 });
      expect(session.moveCommandPicker(1)).toBe(false);
      expect(session.confirmCommandPicker()).toBeNull();
      expect(session.view().commandPicker).toEqual({ items: [], index: 0 });
      session.closeCommandPicker();
      expect(session.view().commandPicker).toBeNull();
      expect(sent).toEqual([]);
      expect(client.snapshot()?.turns ?? []).toHaveLength(0);
    } finally {
      await session.close();
    }
  }, 30_000);
});
