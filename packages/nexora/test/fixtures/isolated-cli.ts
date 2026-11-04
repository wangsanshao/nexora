import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";
import { runCli as runProductionCli, type CliIo, type CliRunOptions } from "../../src/cli/run-cli.js";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** Existing CLI tests must never discover a developer's real user config or trust. */
export function runCli(args: readonly string[], io: CliIo, version: string, options: CliRunOptions = {}): Promise<number> {
  const homeDirectory = mkdtempSync(path.join(tmpdir(), "nexora-cli-test-home-"));
  homes.push(homeDirectory);
  return runProductionCli(args, io, version, {
    ...options,
    configuration: { homeDirectory, environment: {
      ...(process.env.NEXORA_STATE_DIR === undefined ? {} : { NEXORA_STATE_DIR: process.env.NEXORA_STATE_DIR }),
      ...(args[0] === "auth" && process.env.OPENAI_API_KEY !== undefined ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY } : {}),
    }, ...options.configuration },
  });
}
