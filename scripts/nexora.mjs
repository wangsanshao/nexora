#!/usr/bin/env node
/**
 * Runs the built CLI with the arguments passed to this script.
 *
 *   pnpm nexora -- exec --fake "hello"
 *   pnpm nexora -- doctor
 *
 * It exists so the manual verification step does not require typing the full
 * path to `packages/nexora/dist/bin/nexora.js`. The output stays untouched
 * (`stdio: inherit`) because `--jsonl` output is parsed by the caller.
 *
 * A leading `--` is dropped so both `pnpm nexora -- --version` and
 * `pnpm nexora --version` behave the same when the package manager forwards it.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(repositoryRoot, "packages", "nexora", "dist", "bin", "nexora.js");

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
// `pnpm nexora` with no arguments opens the interactive surface.
if (args.length === 0) args.push("tui");

if (!existsSync(entry)) {
  console.error("[nexora] the CLI is not built yet: run `pnpm build` or start `pnpm dev` first");
  process.exit(1);
}

const child = spawn(process.execPath, [entry, ...args], { cwd: process.cwd(), stdio: "inherit" });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("exit", (code, signal) => {
  if (signal !== null) {
    process.exit(128 + (signal === "SIGINT" ? 2 : 15));
  }
  process.exit(code ?? 0);
});
