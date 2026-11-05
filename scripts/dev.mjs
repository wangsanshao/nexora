#!/usr/bin/env node
/**
 * Development loop: incremental type-check build, then keep the TUI bundle in
 * sync.
 *
 * `tsc -b --watch` emits `dist/tui/app.js` from `src/tui/app.tsx`, which
 * overwrites the self-contained esbuild bundle that `scripts/build-tui.mjs`
 * produces. Re-bundling after every completed compilation is what keeps
 * `nexora tui` runnable while editing; without it the surface breaks as soon as
 * the watcher recompiles.
 *
 * Tests are not started here: `vitest` has its own watch mode and a rerun storm
 * from two watchers is worse than two terminals.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..");
const tuiScript = path.join(scriptDirectory, "build-tui.mjs");
// `typescript/bin/tsc` is not an exported subpath, so derive it from the
// package entry that `resolve` does allow.
const tscEntry = path.resolve(
  path.dirname(createRequire(import.meta.url).resolve("typescript")),
  "..",
  "bin",
  "tsc",
);

function runOnce(label, entry, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd: repositoryRoot, stdio: "inherit" });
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

async function bundleTui() {
  await runOnce("build-tui", tuiScript, []);
}

if (!(await runOnce("initial build", tscEntry, ["-b"]))) {
  console.error("[dev] Fix the build errors above; nothing was started.");
  process.exit(1);
}
await bundleTui();

// `--preserveWatchOutput` keeps the completion marker in the stream instead of
// letting tsc clear the terminal, which is what makes it observable here.
const watcher = spawn(
  process.execPath,
  [tscEntry, "-b", "--watch", "--preserveWatchOutput"],
  { cwd: repositoryRoot, stdio: ["ignore", "pipe", "pipe"] },
);

let bundling = false;
let pending = false;

async function rebuildTui() {
  if (bundling) {
    pending = true;
    return;
  }
  bundling = true;
  try {
    await bundleTui();
  } finally {
    bundling = false;
    if (pending) {
      pending = false;
      void rebuildTui();
    }
  }
}

const watchMarker = "Watching for file changes";

function forward(stream, output) {
  let tail = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    output.write(chunk);
    tail += chunk;
    if (tail.includes(watchMarker)) {
      tail = "";
      void rebuildTui();
      return;
    }
    // Keep only enough to catch a marker split across two chunks.
    tail = tail.slice(-watchMarker.length * 2);
  });
}

forward(watcher.stdout, process.stdout);
forward(watcher.stderr, process.stderr);

const stop = (signal) => {
  watcher.kill(signal);
  // tsc exits on the signal in practice; the timer only prevents a hang.
  setTimeout(() => process.exit(0), 2_000).unref();
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

watcher.on("exit", (code, signal) => {
  if (signal !== null) process.exit(0);
  process.exit(code ?? 0);
});

console.log("[dev] watching src; run the CLI from packages/nexora/dist/bin/nexora.js");
