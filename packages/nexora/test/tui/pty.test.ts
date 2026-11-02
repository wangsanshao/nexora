import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { spawn as spawnPty, type IPty } from "node-pty";
import { describe, expect, it } from "vitest";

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
function spawnTui(columns: number): PtyHarness {
  const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-pty-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env["CI"];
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
      await harness.waitFor((clean) => clean.includes("-".repeat(79)), "the 80-column frame");
      expect(harness.clean()).toContain("nexora · thread-tui-");
      expect(harness.clean()).toContain("ready · Enter sends");
      expect(harness.raw()).toContain("\u001b[?25l");

      const beforeResize = harness.raw().length;
      harness.term.resize(120, 30);
      await harness.waitFor(
        () => harness.raw().slice(beforeResize).includes("-".repeat(119)),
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

  it("accepts typed input and renders the scripted reply", async () => {
    const harness = spawnTui(80);
    try {
      await harness.waitFor((clean) => clean.includes("ready · Enter sends"), "the idle frame");

      harness.term.write("hi\r");
      await harness.waitFor((clean) => clean.includes("Echo: hi"), "the agent reply");
      await harness.waitFor((clean) => clean.includes("status: completed"), "the completed status");

      harness.term.write("\u0003");
      const exit = await harness.exited;
      expect(exit.exitCode).toBe(130);
    } finally {
      harness.dispose();
    }
  }, 60_000);
});
