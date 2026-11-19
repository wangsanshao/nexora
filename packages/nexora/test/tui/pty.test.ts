import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { spawn as spawnPty, type IPty } from "node-pty";
import { describe, expect, it } from "vitest";

import { installCodexPromptSamples } from "../fixtures/command-home.js";
import { stripAnsi } from "./render-harness.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const cliPath = path.join(packageRoot, "dist", "bin", "nexora.js");
const cliBuilt = existsSync(cliPath);

interface PtyExit {
  readonly exitCode: number;
  readonly signal?: number;
}

interface PtyHarness {
  readonly term: IPty;
  readonly stateRoot: string;
  raw(): string;
  clean(): string;
  waitFor(predicate: (clean: string) => boolean, label: string, timeoutMs?: number): Promise<void>;
  readonly exited: Promise<PtyExit>;
  dispose(): void;
}

/**
 * Runs the built CLI inside a real pseudo-terminal.
 *
 * `CI` is removed from the environment on purpose: Ink treats any CI process as
 * non-interactive and then never paints frames or subscribes to resize, even
 * when the streams are TTYs.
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
    clean: () => stripAnsi(output),
    async waitFor(predicate, label, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(stripAnsi(output))) {
        if (readExit() !== null) {
          throw new Error(`the CLI exited before ${label}\n--- terminal output ---\n${stripAnsi(output)}`);
        }
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${label}\n--- terminal output ---\n${stripAnsi(output)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
    dispose() {
      if (readExit() === null) term.kill();
      rmSync(stateRoot, { recursive: true, force: true });
    },
  };
}

// Runs on every platform the built CLI can start on. Windows uses ConPTY through
// the same node-pty API; the PTY spike already proved resize and Ctrl+C delivery
// there, and state storage now has ACLs plus file-level durability (ADR-0031/0032).
describe.skipIf(!cliBuilt)("TUI under a real PTY", () => {
  it("renders at 80 columns, repaints on resize and restores the cursor", async () => {
    const harness = spawnTui(80);
    try {
      await harness.waitFor((clean) => clean.includes("─".repeat(78)), "the 80-column frame");
      expect(harness.clean()).toContain("nexora v");
      expect(harness.clean()).toContain("thread-tui-");
      expect(harness.clean()).toContain("Ask nexora to do anything");
      expect(harness.clean()).toContain("ready · scripted-chat · Enter sends");
      expect(harness.raw()).toContain("\u001b[?25l");

      const beforeResize = harness.raw().length;
      harness.term.resize(120, 30);
      await harness.waitFor(
        () => harness.raw().slice(beforeResize).includes("─".repeat(118)),
        "the 120-column frame after resize",
      );

      harness.term.write("\u0003");
      const exit = await harness.exited;
      expect(exit.exitCode).toBe(130);
      expect(harness.raw()).toContain("\u001b[?25h");
    } finally {
      harness.dispose();
    }
  }, 60_000);

  it("applies user configuration while accepting typed input and rendering the scripted reply", async () => {
    const harness = spawnTui(80, true);
    try {
      await harness.waitFor((clean) => clean.includes("ready · scripted-chat · Enter sends"), "the idle frame");

      harness.term.write("hi\r");
      await harness.waitFor((clean) => clean.includes("Echo: hi"), "the agent reply");
      await harness.waitFor((clean) => clean.includes("status: completed"), "the completed status");
      expect(harness.clean()).toContain("55.8k");

      harness.term.write("\u0003");
      const exit = await harness.exited;
      expect(exit.exitCode).toBe(130);
      const { SegmentedThreadJournal } = await import("../../src/adapters/persistence/segmented-thread-journal.js");
      const directories = readdirSync(path.join(harness.stateRoot, "threads"));
      expect(directories).toHaveLength(1);
      const records = SegmentedThreadJournal.readRecords(decodeURIComponent(directories[0]!) as never, harness.stateRoot);
      const step = records.find((record) => record.payload.type === "samplingStep.started")!;
      expect(step.payload.type === "samplingStep.started" && step.payload.snapshot.model.parameters).toEqual({ temperature: 0.37 });
    } finally {
      harness.dispose();
    }
  }, 60_000);

  it("lists a Codex prompt as a candidate and sends its expansion, with the arguments appended", async () => {
    const harness = spawnTui(100, false, (home) => {
      const prompts = path.join(home, ".codex", "prompts");
      mkdirSync(prompts, { recursive: true, mode: 0o755 });
      installCodexPromptSamples(prompts);
    });
    try {
      await harness.waitFor((clean) => clean.includes("ready · scripted-chat · Enter sends"), "the idle frame");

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

      harness.term.write("\u0003");
      expect((await harness.exited).exitCode).toBe(130);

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
  }, 60_000);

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
      await harness.waitFor((clean) => clean.includes("ready · scripted-chat · Enter sends"), "the idle frame");

      harness.term.write("/mcp\r");
      await harness.waitFor((clean) => clean.includes("• fake: connected"), "the /mcp panel");
      expect(harness.clean()).toContain("mcp · 1 server(s)");
      expect(harness.clean()).toContain("(6 tools)");

      harness.term.write("\u0003");
      expect((await harness.exited).exitCode).toBe(130);
    } finally {
      harness.dispose();
    }
  }, 60_000);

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
      await harness.waitFor((clean) => clean.includes("ready · scripted-chat · Enter sends"), "the idle frame");

      harness.term.write("/skill\r");
      await harness.waitFor((clean) => clean.includes("skill · 1 skill(s)"), "the skill picker header");
      await harness.waitFor((clean) => clean.includes("pdf: Read PDF files"), "the skill candidate");

      harness.term.write("\r");
      await harness.waitFor((clean) => clean.includes("> $pdf"), "the $pdf mention in the composer");
      // Nothing was submitted: the sigil waits for the user's own Enter.
      expect(harness.clean()).not.toContain("Echo:");

      harness.term.write("\u0003");
      expect((await harness.exited).exitCode).toBe(130);
    } finally {
      harness.dispose();
    }
  }, 60_000);

  it("lists rule file names from the /rule panel", async () => {
    const harness = spawnTui(100, false, (home) => {
      mkdirSync(path.join(home, ".nexora"), { mode: 0o700 });
      mkdirSync(path.join(home, ".nexora", "rules"), { mode: 0o700 });
      writeFileSync(path.join(home, ".nexora", "rules", "code-style.md"), "# Style\n", { mode: 0o600 });
      writeFileSync(path.join(home, ".nexora", "rules", "naming.md"), "# Naming\n", { mode: 0o600 });
    });
    try {
      await harness.waitFor((clean) => clean.includes("ready · scripted-chat · Enter sends"), "the idle frame");

      harness.term.write("/rule\r");
      await harness.waitFor((clean) => clean.includes("rules · 2 file(s)"), "the rule panel header");
      expect(harness.clean()).toContain("• code-style.md");
      expect(harness.clean()).toContain("• naming.md");

      harness.term.write("\u0003");
      expect((await harness.exited).exitCode).toBe(130);
    } finally {
      harness.dispose();
    }
  }, 60_000);

  it("keeps an unknown slash command in the composer and sends nothing", async () => {
    const harness = spawnTui(100);
    try {
      await harness.waitFor((clean) => clean.includes("ready · scripted-chat · Enter sends"), "the idle frame");
      harness.term.write("/nosuchcommand hello\r");
      await harness.waitFor((clean) => clean.includes("! Unknown command /nosuchcommand"), "the unknown-command notice");
      expect(harness.clean()).toContain("> /nosuchcommand hello");
      expect(harness.clean()).not.toContain("Echo:");
      harness.term.write("\u0003");
      expect((await harness.exited).exitCode).toBe(130);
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
  }, 60_000);
});
