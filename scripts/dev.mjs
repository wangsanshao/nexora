#!/usr/bin/env node
/**
 * Single-terminal development loop.
 *
 *   pnpm dev                 build watch + TUI bundle + vitest watch
 *   pnpm dev -- <nexora ...> build watch + TUI bundle, re-running the CLI after
 *                            every successful compilation
 *
 * `tsc -b --watch` emits `dist/tui/app.js` from `src/tui/app.tsx`, which
 * overwrites the self-contained esbuild bundle that `scripts/build-tui.mjs`
 * produces. Re-bundling after every completed compilation is what keeps
 * `nexora tui` runnable while editing; without it the surface breaks as soon as
 * the watcher recompiles.
 *
 * The two modes are exclusive on purpose: an actively re-run CLI plus a test
 * suite that reruns on every save fight for the same terminal and the same CPU,
 * and neither output stays readable. The interactive TUI always needs its own
 * terminal because it requires a TTY.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..");
const tuiScript = path.join(scriptDirectory, "build-tui.mjs");
const cliEntry = path.join(repositoryRoot, "packages", "nexora", "dist", "bin", "nexora.js");
const require = createRequire(import.meta.url);

// `typescript/bin/tsc` is not an exported subpath, so derive it from the
// package entry that `resolve` does allow.
const tscEntry = path.resolve(path.dirname(require.resolve("typescript")), "..", "bin", "tsc");
const vitestPackage = require.resolve("vitest/package.json");
const vitestEntry = path.resolve(
  path.dirname(vitestPackage),
  JSON.parse(readFileSync(vitestPackage, "utf8")).bin.vitest,
);

const rawArgs = process.argv.slice(2);
const cliArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
const childEnvironment = { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1" };

const children = new Set();
let cliChild = null;
let cliStopping = false;

function spawnChild(command, args, options = {}) {
  const child = spawn(command, args, { cwd: repositoryRoot, env: childEnvironment, ...options });
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

function runOnce(label, entry, args) {
  return new Promise((resolve) => {
    const child = spawnChild(process.execPath, [entry, ...args], { stdio: "inherit" });
    child.on("exit", (code) => {
      if (code !== 0) console.error(`[dev] ${label} failed (exit ${code ?? "signal"})`);
      resolve(code === 0);
    });
    child.on("error", (error) => {
      console.error(`[dev] ${label} could not start: ${error.message}`);
      resolve(false);
    });
  });
}

/** Prefixes each line so two watchers can share one terminal. */
function capture(child, label) {
  const forward = (stream) => {
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) process.stdout.write(`${label} ${line}\n`);
    });
  };
  forward(child.stdout);
  forward(child.stderr);
}

async function bundleTui() {
  await runOnce("build-tui", tuiScript, []);
}

async function stopCli() {
  const previous = cliChild;
  if (previous === null) return;
  cliChild = null;
  cliStopping = true;
  const exited = new Promise((resolve) => previous.once("exit", resolve));
  previous.kill("SIGTERM");
  // A run that ignores SIGTERM must not block the next build forever.
  const escalate = setTimeout(() => previous.kill("SIGKILL"), 2_000);
  await exited;
  clearTimeout(escalate);
  cliStopping = false;
}

async function startCli() {
  await stopCli();
  if (cliArgs.length === 0) return;
  const child = spawnChild(process.execPath, [cliEntry, ...cliArgs], { stdio: "inherit" });
  cliChild = child;
  child.on("exit", (code, signal) => {
    if (cliChild === child) cliChild = null;
    if (signal === null && code !== 0 && !cliStopping) {
      console.error(`[dev] CLI exited with ${code}; waiting for the next build`);
    }
  });
}

if (!(await runOnce("initial build", tscEntry, ["-b"]))) {
  console.error("[dev] Fix the build errors above; nothing was started.");
  process.exit(1);
}
await bundleTui();

// `--preserveWatchOutput` keeps the completion marker in the stream instead of
// letting tsc clear the terminal, which is what makes it observable here.
const watcher = spawnChild(
  process.execPath,
  [tscEntry, "-b", "--watch", "--preserveWatchOutput"],
  { stdio: ["ignore", "pipe", "pipe"] },
);

const watchMarker = "Watching for file changes";
let busy = false;
let pending = false;

async function afterCompilation() {
  if (busy) {
    pending = true;
    return;
  }
  busy = true;
  try {
    await bundleTui();
    await startCli();
  } finally {
    busy = false;
    if (pending) {
      pending = false;
      void afterCompilation();
    }
  }
}

function watchTscOutput(stream) {
  let tail = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    process.stdout.write(chunk);
    tail += chunk;
    if (!tail.includes(watchMarker)) {
      // Keep only enough to catch a marker split across two chunks.
      tail = tail.slice(-watchMarker.length * 2);
      return;
    }
    tail = "";
    void afterCompilation();
  });
}

watchTscOutput(watcher.stdout);
watchTscOutput(watcher.stderr);

if (cliArgs.length === 0) {
  // `dot` keeps 143 files from burying the build output; failures still print in
  // full. stdin stays attached so vitest's `q`/`h` keys work.
  const vitest = spawnChild(
    process.execPath,
    [vitestEntry, "--watch", "--reporter=dot"],
    { stdio: ["inherit", "pipe", "pipe"] },
  );
  capture(vitest, "[vitest]");
  console.log("[dev] tsc + vitest watching; Ctrl-C stops both");
} else {
  console.log(`[dev] tsc watching; runs "nexora ${cliArgs.join(" ")}" after each build; Ctrl-C stops`);
}
console.log("[dev] run the CLI with `pnpm nexora -- exec --fake \"hello\"`; the interactive TUI needs its own terminal");

const shutdown = () => {
  for (const child of children) child.kill("SIGTERM");
  // Do not hang on a child that ignores the signal.
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
    process.exit(0);
  }, 2_000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// A wrapper that disappears without forwarding a signal must not leave two
// watchers running behind the developer's back.
setInterval(() => {
  if (process.ppid === 1) shutdown();
}, 2_000).unref();

watcher.on("exit", (code, signal) => {
  if (signal !== null || code === 0) {
    for (const child of children) child.kill("SIGTERM");
    process.exit(0);
  }
  for (const child of children) child.kill("SIGTERM");
  process.exit(code ?? 1);
});
