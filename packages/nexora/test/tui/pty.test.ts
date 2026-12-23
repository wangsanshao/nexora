import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { spawn as spawnPty, type IPty } from "node-pty";
import { describe, expect, it } from "vitest";

import { AgentClient } from "../../src/application/client/agent-client.js";
import { createFakeReadFileTool } from "../../src/application/tools/fake-tools.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { threadId } from "../../src/domain/model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "../../src/ports/model-provider.js";
import { COMPOSER_PLACEHOLDER_IDLE } from "../../src/tui/app.js";
import { installCodexPromptSamples } from "../fixtures/command-home.js";
import { completeFrameBytes, renderScreen, stripAnsi } from "./render-harness.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = path.join(packageRoot, "dist", "bin", "nexora.js");
const cliBuilt = existsSync(cliPath);

/**
 * Opt-in readiness marker emitted by the TUI (see `READY_MARKER` in app.tsx)
 * only when `NEXORA_TUI_READY_MARKER=1`. Ink installs stdin handling from a
 * passive effect after the first frame is painted, so a test that writes input
 * the moment it sees the first frame races that setup and its `\r` can be
 * rewritten to `\n` by the still-cooked terminal, silently dropping the Enter.
 * Tests wait for this marker before writing, which removes the race.
 */
const READY_MARKER = "\u001b[?2099h";

const IDLE_STATUS_LINE = "ready · scripted-chat · Enter sends";

/** The settled empty-session frame: welcome banner, composer and status lines. */
function isIdleFrame(clean: string): boolean {
  return clean.includes("nexora v")
    && clean.includes("thread-tui-")
    && clean.includes(COMPOSER_PLACEHOLDER_IDLE)
    && clean.includes(IDLE_STATUS_LINE);
}

async function waitForInputReady(
  output: () => string,
  readExit: () => PtyExit | null,
  timeoutMs = 25_000,
): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (!output().includes(READY_MARKER)) {
    if (readExit() !== null) {
      throw new Error(`the CLI exited before the input-ready marker\n--- terminal output ---\n${renderScreen(completeFrameBytes(output()))}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for the input-ready marker after ${Date.now() - startedAt}ms\n--- terminal output ---\n${renderScreen(completeFrameBytes(output()))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  // The marker is written from `onReady`, which Ink only runs after it has
  // installed raw mode, but the raw-mode termios change and the readable
  // listener are not yet observable to the pty master on Node 22 under CI
  // load. Give the slave one extra settle tick so the first write can not
  // still be read through the cooked terminal (the ICRNL CR→LF race).
  await new Promise((resolve) => setTimeout(resolve, 50));
}

/** Emits one `read_file` call and then a final text, mirroring the scripted exec preview. */
function focusSeedProvider(): ModelProvider {
  let call = 0;
  return {
    id: "scripted",
    async resolveModel() {
      return {
        provider: "scripted",
        model: "scripted-chat",
        capabilities: { toolCalls: true, parallelToolCalls: false, reasoningSummaries: false, providerOpaqueState: false, structuredOutput: false, imageInput: false },
        opaqueStateCompatibilityKey: null,
      };
    },
    sample(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      call += 1;
      const events: ModelStreamEvent[] = call === 1
        ? [
            { type: "response.started", responseId: "response-seed-1", requestId: "request-seed-1" },
            { type: "tool_call.started", providerItemId: "seed-tool-1", providerCallId: "seed-call-1", providerOutputIndex: 0, name: "read_file" },
            { type: "tool_call.done", providerItemId: "seed-tool-1", providerCallId: "seed-call-1", providerOutputIndex: 0, name: "read_file", argumentsJson: '{"path":"prompt.txt"}' },
            { type: "response.completed", responseId: "response-seed-1" },
          ]
        : [
            { type: "response.started", responseId: "response-seed-2", requestId: "request-seed-2" },
            { type: "output_text.done", providerItemId: "seed-text-1", text: "fake final: hello world" },
            { type: "response.completed", responseId: "response-seed-2" },
          ];
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

interface PtyExit {
  readonly exitCode: number | undefined;
  readonly signal?: number;
}

/**
 * ConPTY (Windows) can turn the Ctrl+C byte into a console control event
 * instead of delivering it as input, so the child either exits without a POSIX
 * 130 code or does not exit at all (see spikes/pty, which records this as
 * informational on win32). The 130 contract is only asserted on POSIX; on
 * Windows the only requirement is that the child actually exits.
 */
async function sendCtrlC(term: IPty, exited: Promise<PtyExit>): Promise<PtyExit> {
  term.write("\u0003");
  const exit = await Promise.race([
    exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
  ]);
  if (exit !== null) return exit;
  if (process.platform === "win32") {
    term.kill();
    return await exited;
  }
  throw new Error("the CLI did not exit after Ctrl+C");
}

function expectCtrlCExit(exit: PtyExit): void {
  if (process.platform === "win32") {
    expect(exit.exitCode === 130 || exit.exitCode === 0 || exit.exitCode === undefined).toBe(true);
  } else {
    expect(exit.exitCode).toBe(130);
  }
}

/**
 * Stops the TUI child and removes its state directory. On Windows an open
 * SQLite handle keeps `projection.sqlite` locked with EBUSY until the child
 * process has actually exited; `term.kill()` only starts that teardown, so
 * cleanup must await the exit and still retry transient unlink errors.
 */
async function stopAndRemoveStateRoot(
  term: IPty,
  exited: Promise<PtyExit>,
  hasExited: () => boolean,
  stateRoot: string,
): Promise<void> {
  if (!hasExited()) {
    term.kill();
    await Promise.race([
      exited,
      new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    ]);
  }
  rmSync(stateRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

interface PtyHarness {
  readonly term: IPty;
  readonly stateRoot: string;
  raw(): string;
  clean(): string;
  waitFor(predicate: (clean: string) => boolean, label: string, timeoutMs?: number): Promise<void>;
  /** Waits for the opt-in input-readiness marker in the raw byte stream. */
  waitForReady(timeoutMs?: number): Promise<void>;
  readonly exited: Promise<PtyExit>;
  dispose(): void;
}

function waitForIdleFrame(harness: PtyHarness, label = "the idle frame"): Promise<void> {
  return harness.waitFor(isIdleFrame, label);
}

/** Waits for a raw terminal protocol sequence that may trail the exit event. */
async function waitForRawSequence(harness: PtyHarness, sequence: string, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!harness.raw().includes(sequence)) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label} in the raw terminal stream`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Environment for the built CLI under a PTY.
 *
 * `CI` is removed on purpose: Ink treats any CI process as non-interactive and
 * then never paints frames or subscribes to resize, even when the streams are
 * TTYs. The startup update check is disabled so no background request can
 * repaint the frame while a test is asserting on it.
 */
function buildPtyEnv(stateRoot: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env["CI"];
  delete env["NEXORA_MODEL"];
  env["HOME"] = stateRoot;
  env["USERPROFILE"] = stateRoot;
  env["FORCE_COLOR"] = "0";
  env["NO_COLOR"] = "1";
  env["NEXORA_TUI_READY_MARKER"] = "1";
  // Keep the real CLI from touching the npm registry during PTY tests.
  env["NEXORA_DISABLE_UPDATE_CHECK"] = "1";
  return env;
}

/**
 * Runs the built CLI inside a real pseudo-terminal.
 */
function spawnTui(columns: number, configured = false, prepare?: (home: string) => void): PtyHarness {
  const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-pty-"));
  if (configured) {
    mkdirSync(path.join(stateRoot, ".nexora"), { mode: 0o700 });
    writeFileSync(path.join(stateRoot, ".nexora", "config.jsonc"), JSON.stringify({
      schemaVersion: 1, modelParameters: { temperature: 0.37 }, retryPolicy: { maxAttempts: 1 },
      contextBudget: { contextWindowTokens: 64_000 },
    }), { mode: 0o600 });
  }
  prepare?.(stateRoot);
  const env = buildPtyEnv(stateRoot);

  const term = spawnPty(process.execPath, [cliPath, "tui", "--state-dir", stateRoot], {
    name: "xterm-256color",
    cols: columns,
    rows: 30,
    cwd: packageRoot,
    env,
  });

  let output = "";
  term.onData((data) => {
    output += data;
  });
  let exitRecord: PtyExit | null = null;
  const readExit = (): PtyExit | null => exitRecord;
  const exited = new Promise<PtyExit>((resolve) => {
    term.onExit((event) => {
      exitRecord = event;
      resolve(event);
    });
  });

  return {
    term,
    stateRoot,
    exited,
    raw: () => output,
    // Only render complete synchronized frames: a PTY read can end mid-frame,
    // and the partial prefix would otherwise show a half-painted screen.
    clean: () => renderScreen(completeFrameBytes(output)),
    async waitFor(predicate, label, timeoutMs = 25_000) {
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      while (!predicate(renderScreen(completeFrameBytes(output)))) {
        if (readExit() !== null) {
          throw new Error(`the CLI exited before ${label}\n--- terminal output ---\n${renderScreen(completeFrameBytes(output))}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${label} after ${Date.now() - startedAt}ms\n--- terminal output ---\n${renderScreen(completeFrameBytes(output))}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
    waitForReady(timeoutMs = 25_000) {
      return waitForInputReady(() => output, readExit, timeoutMs);
    },
    dispose() {
      if (readExit() === null) term.kill();
      rmSync(stateRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

// Runs on every platform the built CLI can start on. Windows uses ConPTY through
// the same node-pty API; the PTY spike already proved resize and Ctrl+C delivery
// there, and state storage now has ACLs plus file-level durability (ADR-0031/0032).
describe.skipIf(!cliBuilt)("TUI under a real PTY", { timeout: 30_000 }, () => {
  it("renders at 80 columns, repaints on resize and restores the cursor", async () => {
    const harness = spawnTui(80);
    try {
      await harness.waitFor(
        (clean) => isIdleFrame(clean) && clean.includes("─".repeat(78)),
        "the complete 80-column idle frame",
      );
      expect(harness.clean()).toContain("nexora v");
      expect(harness.clean()).toContain("thread-tui-");
      expect(harness.clean()).toContain(COMPOSER_PLACEHOLDER_IDLE);
      expect(harness.clean()).toContain(IDLE_STATUS_LINE);
      expect(harness.raw()).toContain("\u001b[?25l");
      // The TUI owns a private screen so scrollback can not offset Ink's repaints.
      expect(harness.raw()).toContain("\u001b[?1049h");

      harness.term.resize(120, 30);
      await harness.waitFor(
        (clean) => isIdleFrame(clean) && clean.includes("─".repeat(118)),
        "the complete 120-column idle frame after resize",
      );
      expect(harness.clean()).toContain(COMPOSER_PLACEHOLDER_IDLE);
      expect(harness.clean()).toContain(IDLE_STATUS_LINE);

      const exit = await sendCtrlC(harness.term, harness.exited);
      expectCtrlCExit(exit);
      await waitForRawSequence(harness, "\u001b[?25h", "the cursor restore sequence");
      await waitForRawSequence(harness, "\u001b[?1049l", "the alternate-screen exit sequence");
      expect(harness.raw()).toContain("\u001b[?25h");
      expect(harness.raw()).toContain("\u001b[?1049l");
    } finally {
      harness.dispose();
    }
  });

  it("applies user configuration while accepting typed input and rendering the scripted reply", async () => {
    const harness = spawnTui(80, true);
    try {
      await waitForIdleFrame(harness);

      await harness.waitForReady();
      harness.term.write("hi\r");
      await harness.waitFor((clean) => clean.includes("Echo: hi"), "the agent reply");
      await harness.waitFor(
        (clean) => clean.includes("status: completed") && clean.includes("55.8k"),
        "the completed status and context line",
      );
      expect(harness.clean()).toContain("55.8k");

      const exit = await sendCtrlC(harness.term, harness.exited);
      expectCtrlCExit(exit);
      const { SegmentedThreadJournal } = await import("../../src/adapters/persistence/segmented-thread-journal.js");
      const directories = readdirSync(path.join(harness.stateRoot, "threads"));
      expect(directories).toHaveLength(1);
      const records = SegmentedThreadJournal.readRecords(decodeURIComponent(directories[0]!) as never, harness.stateRoot);
      const step = records.find((record) => record.payload.type === "samplingStep.started")!;
      expect(step.payload.type === "samplingStep.started" && step.payload.snapshot.model.parameters).toEqual({ temperature: 0.37 });
    } finally {
      harness.dispose();
    }
  });

  // On ConPTY (Windows) this is the one remaining typed-input case that times
  // out. The other typed-input cases (the plain reply, /mcp, /skill, /rule and
  // the unknown command) all pass there, so `waitForReady()` works and raw-mode
  // text delivery is not the problem. What is unique here is the candidate-list
  // interaction: typing a bare prefix, waiting on the [codex] candidate frame,
  // then completing with Tab. That interaction chain does not settle under
  // ConPTY (Tab is a control byte, like the Ctrl+G BEL ConPTY already swallows).
  // The behaviour is covered without a PTY by the TuiSession unit tests —
  // `show up as completion candidates with a [codex] tag` and `are invoked …
  // ARGUMENTS` in commands-session.test.ts, and `completes with Tab` in
  // app.test.tsx / app-commands.test.tsx — so this is a ConPTY environment
  // limit, not a nexora bug.
  it.skipIf(process.platform === "win32")("lists a Codex prompt as a candidate and sends its expansion, with the arguments appended", async () => {
    const harness = spawnTui(100, false, (home) => {
      const prompts = path.join(home, ".codex", "prompts");
      mkdirSync(prompts, { recursive: true, mode: 0o755 });
      installCodexPromptSamples(prompts);
    });
    try {
      await waitForIdleFrame(harness);

      await harness.waitForReady();
      harness.term.write("/opsx-pro");
      await harness.waitFor(
        (clean) => /\/opsx-propose\s+\[codex\]\s+Propose a new change/u.test(clean),
        "the Codex candidate with its source tag",
      );
      // The files' own `argument-hint: command arguments` is not shown.
      expect(harness.clean()).not.toContain("command arguments");

      // Tab completes the name. Keys are sent one at a time, as typed: a single
      // chunk is a paste, and a pasted Tab is text, not a completion.
      harness.term.write("\t");
      await harness.waitFor((clean) => clean.includes("> /opsx-propose▌"), "the completed name");
      harness.term.write(" add dark mode");
      await harness.waitFor((clean) => clean.includes("> /opsx-propose add dark mode"), "the typed command line");
      harness.term.write("\r");
      await harness.waitFor((clean) => /opsx-propose expanded \d+\.\d KiB/u.test(clean), "the expansion notice");
      await harness.waitFor((clean) => clean.includes("status: completed"), "the completed Turn");
      // The scripted model echoes the first characters of what it was sent.
      expect(harness.clean()).toContain("Echo: Propose a new change - create the change");

      expectCtrlCExit(await sendCtrlC(harness.term, harness.exited));

      const { SegmentedThreadJournal } = await import("../../src/adapters/persistence/segmented-thread-journal.js");
      const directories = readdirSync(path.join(harness.stateRoot, "threads"));
      expect(directories).toHaveLength(1);
      const records = SegmentedThreadJournal.readRecords(decodeURIComponent(directories[0]!) as never, harness.stateRoot);
      const steer = records.map((record) => record.payload).find((payload) => payload.type === "turn.steerQueued");
      const text = JSON.stringify(steer);
      // The whole sample went out as one user message, with the arguments after it.
      expect(text).toContain("Propose a new change - create the change and generate all artifacts in one step.");
      expect(text).toContain("ARGUMENTS: add dark mode");
    } finally {
      harness.dispose();
    }
  });

  it("opens the /mcp panel over a configured server", async () => {
    const fixture = path.resolve(packageRoot, "test", "fixtures", "fake-mcp-server.mjs");
    const harness = spawnTui(100, false, (home) => {
      mkdirSync(path.join(home, ".nexora"), { mode: 0o700 });
      writeFileSync(path.join(home, ".nexora", "config.jsonc"), JSON.stringify({
        schemaVersion: 1,
        mcp: { servers: [{ name: "fake", command: process.execPath, args: [fixture], readOnly: true, timeoutMs: 5_000 }] },
      }), { mode: 0o600 });
    });
    try {
      await waitForIdleFrame(harness);

      await harness.waitForReady();
      harness.term.write("/mcp\r");
      await harness.waitFor(
        (clean) => clean.includes("mcp · 1 server(s)")
          && clean.includes("• fake: connected (6 tools)")
          && clean.includes("Esc closes"),
        "the complete /mcp panel",
      );
      expect(harness.clean()).toContain("mcp · 1 server(s)");
      expect(harness.clean()).toContain("(6 tools)");

      expectCtrlCExit(await sendCtrlC(harness.term, harness.exited));
    } finally {
      harness.dispose();
    }
  });

  it("inserts a $name skill mention from the /skill picker", async () => {
    const harness = spawnTui(100, false, (home) => {
      mkdirSync(path.join(home, ".nexora"), { mode: 0o700 });
      mkdirSync(path.join(home, ".nexora", "skills"), { mode: 0o700 });
      mkdirSync(path.join(home, ".nexora", "skills", "pdf"), { mode: 0o700 });
      writeFileSync(
        path.join(home, ".nexora", "skills", "pdf", "SKILL.md"),
        "---\nname: pdf\ndescription: Read PDF files\n---\nUse the pdf tool.\n",
        { mode: 0o600 },
      );
    });
    try {
      await waitForIdleFrame(harness);

      await harness.waitForReady();
      harness.term.write("/skill\r");
      await harness.waitFor((clean) => clean.includes("skill · 1 skill(s)"), "the skill picker header");
      await harness.waitFor(
        (clean) => clean.includes("> pdf: Read PDF files") && clean.includes("Enter insert"),
        "the complete skill candidate row",
      );

      harness.term.write("\r");
      await harness.waitFor((clean) => clean.includes("> $pdf"), "the $pdf mention in the composer");
      // Nothing was submitted: the sigil waits for the user's own Enter.
      expect(harness.clean()).not.toContain("Echo:");

      expectCtrlCExit(await sendCtrlC(harness.term, harness.exited));
    } finally {
      harness.dispose();
    }
  });

  it("lists rule file names from the /rule panel", async () => {
    const harness = spawnTui(100, false, (home) => {
      mkdirSync(path.join(home, ".nexora"), { mode: 0o700 });
      mkdirSync(path.join(home, ".nexora", "rules"), { mode: 0o700 });
      writeFileSync(path.join(home, ".nexora", "rules", "code-style.md"), "# Style\n", { mode: 0o600 });
      writeFileSync(path.join(home, ".nexora", "rules", "naming.md"), "# Naming\n", { mode: 0o600 });
    });
    try {
      await waitForIdleFrame(harness);

      await harness.waitForReady();
      harness.term.write("/rule\r");
      await harness.waitFor(
        (clean) => clean.includes("rules · 2 file(s)")
          && clean.includes("• code-style.md")
          && clean.includes("• naming.md")
          && clean.includes("Esc closes"),
        "the complete rule panel",
      );
      expect(harness.clean()).toContain("• code-style.md");
      expect(harness.clean()).toContain("• naming.md");

      expectCtrlCExit(await sendCtrlC(harness.term, harness.exited));
    } finally {
      harness.dispose();
    }
  });

  // Shift+Tab in a real terminal is the CSI sequence ESC[Z (`\x1b[Z`), not the
  // Tab control byte. The unit test feeds `\x1b[Z` through a simulated stdin,
  // which does not exercise the pty's byte delivery or Ink's chunked escape
  // parser; this test writes the real bytes through node-pty and asserts the
  // bypass warning line appears, so the macOS iTerm/Terminal path is covered.
  // On Windows ConPTY (observed on Node 22.13.1; Node 24 happened to pass) does
  // not reliably deliver the ESC[Z sequence to the TUI, so the warning line
  // never renders and the case times out at the 30s test limit. Like the plain
  // Tab and Ctrl+G/BEL cases in this file, this is a ConPTY input-delivery
  // limit, not a nexora bug: the Shift+Tab handling is covered
  // platform-independently by the app.test.tsx cases "toggles bypass with
  // Shift+Tab and shows the warning indicator" and "Shift+Tab toggles bypass
  // instead of completing a slash command, while plain Tab still completes".
  it.skipIf(process.platform === "win32")("toggles the approval bypass with a real Shift+Tab (ESC[Z) sequence", async () => {
    const harness = spawnTui(100);
    try {
      await waitForIdleFrame(harness);
      expect(harness.clean()).not.toContain("bypass — approvals auto-approved");

      await harness.waitForReady();
      harness.term.write("\u001b[Z"); // Shift+Tab
      await harness.waitFor(
        (clean) => clean.includes("bypass — approvals auto-approved")
          && clean.includes("! bypass ON — approvals auto-approved"),
        "the bypass warning line and notice",
      );
      expect(harness.clean()).toContain("! bypass ON — approvals auto-approved");

      harness.term.write("\u001b[Z"); // Shift+Tab again toggles back off
      await harness.waitFor(
        (clean) => !clean.includes("bypass — approvals auto-approved")
          && clean.includes("! bypass OFF — approvals require confirmation"),
        "the warning line cleared and the OFF notice shown",
      );
      expect(harness.clean()).toContain("! bypass OFF — approvals require confirmation");

      expectCtrlCExit(await sendCtrlC(harness.term, harness.exited));
    } finally {
      harness.dispose();
    }
  });

  it("opens the /permissions picker over a real pty and selects Bypass approvals", async () => {
    const harness = spawnTui(100);
    try {
      await waitForIdleFrame(harness);

      await harness.waitForReady();
      harness.term.write("/permissions\r");
      await harness.waitFor(
        (clean) => clean.includes("permissions · 2 tier(s)")
          && clean.includes("> Ask for approval — risky tools queue for confirmation")
          && clean.includes("  Bypass approvals — auto-approve every approval request")
          && clean.includes("Enter select"),
        "the complete permissions picker",
      );
      expect(harness.clean()).toContain("> Ask for approval — risky tools queue for confirmation");
      expect(harness.clean()).toContain("  Bypass approvals — auto-approve every approval request");

      harness.term.write("j");
      await harness.waitFor(
        (clean) => clean.includes("> Bypass approvals — auto-approve every approval request")
          && clean.includes("  Ask for approval — risky tools queue for confirmation"),
        "the bypass tier highlighted",
      );

      harness.term.write("\r");
      await harness.waitFor(
        (clean) => clean.includes("bypass — approvals auto-approved")
          && clean.includes("! bypass ON — approvals auto-approved"),
        "the bypass warning line and notice after selecting",
      );
      expect(harness.clean()).toContain("! bypass ON — approvals auto-approved");

      expectCtrlCExit(await sendCtrlC(harness.term, harness.exited));
    } finally {
      harness.dispose();
    }
  });

  // ConPTY does not deliver the Ctrl+G byte (U+0007, BEL) as terminal input on
  // Windows, so the browse footer never renders and the wait times out; the
  // Ctrl+G focus behaviour is covered without a PTY by the TuiSession and app tests.
  it.skipIf(process.platform === "win32")("focuses, expands and exits a seeded tool entry with Ctrl+G/Enter/Esc", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-pty-focus-"));
    const env = buildPtyEnv(stateRoot);

    // Seed a Thread carrying a read_file tool entry in-process (production
    // storage, no projection), then open that exact Thread in the TUI. F4 is
    // not exposed by Ink's `useInput` (see app.tsx), so focus uses Ctrl+G.
    const seedTools = new ToolRegistry();
    seedTools.register(createFakeReadFileTool({ files: { "prompt.txt": "hello world" } }));
    const seedClient = await AgentClient.open({
      stateRoot,
      threadId: threadId("thread-fake-exec-focus"),
      workspaceRoot: stateRoot,
      provider: focusSeedProvider(),
      tools: seedTools,
      enableProjection: false,
      idPrefix: "pty-focus",
    });
    await seedClient.runTurn("hello world");
    await seedClient.close();

    const term = spawnPty(process.execPath, [cliPath, "tui", "--thread", "thread-fake-exec-focus", "--state-dir", stateRoot], {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: packageRoot,
      env,
    });
    let output = "";
    term.onData((data) => {
      output += data;
    });
    let exitRecord: PtyExit | null = null;
    const exited = new Promise<PtyExit>((resolve) => {
      term.onExit((event) => {
        exitRecord = event;
        resolve(event);
      });
    });
    const clean = (): string => renderScreen(completeFrameBytes(output));
    const waitFor = async (predicate: (screen: string) => boolean, label: string): Promise<void> => {
      const startedAt = Date.now();
      const deadline = startedAt + 25_000;
      while (!predicate(clean())) {
        if (exitRecord !== null) {
          throw new Error(`the CLI exited before ${label}\n--- terminal output ---\n${clean()}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${label} after ${Date.now() - startedAt}ms\n--- terminal output ---\n${clean()}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    try {
      await waitFor((screen) => screen.includes("status: completed"), "the seeded transcript");
      await waitForInputReady(() => output, () => exitRecord);
      // Folded by default: summary line plus disclosure suffix, output preview hidden.
      expect(clean()).toContain("✓ Called read_file prompt.txt");
      expect(clean()).toContain("▸ … 1 line");
      expect(clean()).not.toContain("    hello world");

      term.write("\u0007"); // Ctrl+G enters browse mode on the first entry
      await waitFor((screen) => screen.includes("browse · j/k"), "the browse footer");
      expect(clean()).toContain("› > hello world");

      // j/k move across all entry kinds; j reaches the tool entry, then j/k
      // wrap away and back so the tool is focused again.
      term.write("j");
      await waitFor((screen) => screen.includes("› ✓ Called read_file prompt.txt"), "the focused tool entry");
      term.write("j");
      term.write("k");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(clean()).toContain("› ✓ Called read_file prompt.txt");

      term.write("\r"); // Enter expands the focused tool
      await waitFor((screen) => screen.includes("    hello world"), "the expanded output preview");
      expect(clean()).toContain("▾");

      // Esc exits focus. The exit is observed on the fresh frame that follows
      // the key, so the next Ctrl+C cannot merge with the pending Escape byte.
      const beforeEsc = output.length;
      term.write("\u001b");
      await waitFor(
        () => stripAnsi(completeFrameBytes(output).slice(beforeEsc)).includes("Enter sends"),
        "the idle footer after Esc",
      );

      expectCtrlCExit(await sendCtrlC(term, exited));
    } finally {
      await stopAndRemoveStateRoot(term, exited, () => exitRecord !== null, stateRoot);
    }
  });

  // ConPTY does not deliver the Ctrl+G byte (U+0007, BEL) as terminal input:
  // the bell control byte is consumed by the console host instead of reaching
  // the TUI, so the focus footer never renders and the test times out. The
  // Ctrl+G focus behaviour itself is covered without a PTY by the TuiSession
  // unit test (`enters focus with Ctrl+G, moves with j/k and arrows, and exits
  // with Esc`), so this is a ConPTY environment limit, not a nexora bug.
  it.skipIf(process.platform === "win32")("moves the cursor, edits in place, then focuses a tool with Ctrl+G", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-pty-composer-"));
    const env = buildPtyEnv(stateRoot);

    const seedTools = new ToolRegistry();
    seedTools.register(createFakeReadFileTool({ files: { "prompt.txt": "hello world" } }));
    const seedClient = await AgentClient.open({
      stateRoot,
      threadId: threadId("thread-composer-edit"),
      workspaceRoot: stateRoot,
      provider: focusSeedProvider(),
      tools: seedTools,
      enableProjection: false,
      idPrefix: "pty-composer",
    });
    await seedClient.runTurn("hello world");
    await seedClient.close();

    const term = spawnPty(process.execPath, [cliPath, "tui", "--thread", "thread-composer-edit", "--state-dir", stateRoot], {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: packageRoot,
      env,
    });
    let output = "";
    term.onData((data) => {
      output += data;
    });
    let exitRecord: PtyExit | null = null;
    const exited = new Promise<PtyExit>((resolve) => {
      term.onExit((event) => {
        exitRecord = event;
        resolve(event);
      });
    });
    const clean = (): string => renderScreen(completeFrameBytes(output));
    const waitFor = async (predicate: (screen: string) => boolean, label: string): Promise<void> => {
      const startedAt = Date.now();
      const deadline = startedAt + 25_000;
      while (!predicate(clean())) {
        if (exitRecord !== null) {
          throw new Error(`the CLI exited before ${label}\n--- terminal output ---\n${clean()}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${label} after ${Date.now() - startedAt}ms\n--- terminal output ---\n${clean()}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    try {
      await waitFor((screen) => screen.includes("status: completed"), "the seeded transcript");
      await waitForInputReady(() => output, () => exitRecord);

      // Each key is sent and observed separately so the escape sequences never
      // coalesce into one chunk (a merged "\x1b[DX" would lose the "X").
      term.write("abc");
      await waitFor((screen) => screen.includes("> abc▌"), "the typed text");
      term.write("\u001b[D"); // left arrow
      await waitFor((screen) => screen.includes("> ab▌c"), "the cursor moved left");
      term.write("X");
      await waitFor((screen) => screen.includes("> abX▌c"), "the middle insertion");
      term.write("\u0005"); // Ctrl+E -> end of line
      await waitFor((screen) => screen.includes("> abXc▌"), "the cursor at line end");
      term.write("Y");
      await waitFor((screen) => screen.includes("> abXcY▌"), "the text typed at line end");

      term.write("\u0007"); // Ctrl+G enters browse mode
      await waitFor((screen) => screen.includes("browse · j/k"), "the browse footer");
      expect(clean()).toContain("› > hello world");
      term.write("j");
      await waitFor((screen) => screen.includes("› ✓ Called read_file prompt.txt"), "the focused tool entry");

      expectCtrlCExit(await sendCtrlC(term, exited));
    } finally {
      await stopAndRemoveStateRoot(term, exited, () => exitRecord !== null, stateRoot);
    }
  });

  it("keeps an unknown slash command in the composer and sends nothing", async () => {
    const harness = spawnTui(100);
    try {
      await waitForIdleFrame(harness);

      await harness.waitForReady();
      harness.term.write("/nosuchcommand hello\r");
      await harness.waitFor(
        (clean) => clean.includes("! Unknown command /nosuchcommand")
          && clean.includes("> /nosuchcommand hello"),
        "the unknown-command notice and retained composer line",
      );
      expect(harness.clean()).toContain("> /nosuchcommand hello");
      expect(harness.clean()).not.toContain("Echo:");
      expectCtrlCExit(await sendCtrlC(harness.term, harness.exited));
      // No Turn was started: whatever the journal holds, it has no user message.
      const root = path.join(harness.stateRoot, "threads");
      const { SegmentedThreadJournal } = await import("../../src/adapters/persistence/segmented-thread-journal.js");
      for (const directory of existsSync(root) ? readdirSync(root) : []) {
        const records = SegmentedThreadJournal.readRecords(decodeURIComponent(directory) as never, harness.stateRoot);
        expect(records.some((record) => record.payload.type === "turn.steerQueued")).toBe(false);
      }
    } finally {
      harness.dispose();
    }
  });
});
