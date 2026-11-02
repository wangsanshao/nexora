import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { spawn } from "node-pty";

const require = createRequire(import.meta.url);
const nodePtyVersion = (require("node-pty/package.json") as { version: string }).version;
const childPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "child.js");

const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value;
}
// Ink (and other frameworks) treat any CI process as non-interactive; the spike
// must exercise the interactive path.
env["CI"] = "";

const term = spawn(process.execPath, [childPath], {
  name: "xterm-256color",
  cols: 80,
  rows: 30,
  cwd: path.dirname(childPath),
  env,
});

// A stuck ConPTY handle can keep the event loop alive; fail loudly instead of
// letting CI hang until the job timeout.
const watchdog = setTimeout(() => {
  console.error("PTY spike timed out");
  process.exit(1);
}, 60_000);
watchdog.unref();

let output = "";
term.onData((data) => {
  output += data;
});

type ExitRecord = { readonly exitCode: number; readonly signal?: number };
let exitRecord: ExitRecord | null = null;
// Read through a closure so control-flow analysis does not pin the variable to
// its initializer (the assignment happens inside the PTY callback).
const readExit = (): ExitRecord | null => exitRecord;
const exited = new Promise<ExitRecord>((resolve) => {
  term.onExit((event) => {
    exitRecord = event;
    resolve(event);
  });
});

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}\n--- terminal output ---\n${output}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

try {
  await waitFor(() => output.includes('"columns":80'), "the initial 80-column frame");
  const initialFrame = output.slice(0, output.indexOf('"columns":80') + 64);
  assert.match(initialFrame, /"isTTY":true/);
  assert.match(initialFrame, /"rows":30/);
  assert.match(initialFrame, /"raw":true/);
  assert(output.includes("-".repeat(79)), "expected a 79-column separator at 80 columns");
  assert(output.includes("\u001b[?25l"), "expected the child to hide the cursor");

  const beforeResize = output.length;
  term.resize(120, 30);
  await waitFor(() => output.slice(beforeResize).includes('"columns":120'), "the 120-column frame after resize");
  assert(
    output.slice(beforeResize).includes("-".repeat(119)),
    "expected a 119-column separator after resize",
  );

  term.write("a");
  await waitFor(() => output.includes("KEY:61"), "the raw key byte");

  term.write("\u0003");
  const exitedInTime = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 8_000)),
  ]);

  const ctrlCDelivered = exitedInTime && readExit()?.exitCode === 130;
  let cursorRestored = output.includes("\u001b[?25h");

  if (ctrlCDelivered) {
    assert.equal(readExit()?.exitCode, 130, "expected the child to exit with code 130");
    assert.ok(readExit()?.signal === undefined || readExit()?.signal === 0, "expected no terminating signal");
    assert(cursorRestored, "expected the child to restore the cursor after Ctrl+C");
  } else if (process.platform === "win32") {
    // ConPTY may turn Ctrl+C into a console control event instead of input. The
    // spike records the observation and keeps Windows informational; POSIX is
    // the platform the TUI acceptance test relies on.
    term.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    cursorRestored = output.includes("\u001b[?25h");
  } else {
    assert.fail("the child did not exit after Ctrl+C");
  }

  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        node: process.version,
        nodePty: nodePtyVersion,
        initial: { columns: 80, rows: 30, isTTY: true, raw: true },
        resized: { columns: 120, separator: 119 },
        rawKey: "KEY:61",
        ctrlC: ctrlCDelivered ? "delivered" : "conpty-intercepted",
        cursor: cursorRestored ? "restored" : "not-restored",
        exitCode: readExit()?.exitCode ?? null,
        signal: readExit()?.signal ?? null,
      },
      null,
      2,
    ),
  );
} finally {
  if (readExit() === null) term.kill();
  clearTimeout(watchdog);
}

// The PTY master handle can outlive the child on some platforms; the evidence
// is already printed, so exit explicitly instead of waiting for the loop to drain.
process.exit(0);
