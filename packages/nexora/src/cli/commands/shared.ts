import path from "node:path";
import { tmpdir } from "node:os";

export interface CommandIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

export type CommandArgs = { readonly ok: true; readonly stateRoot: string } | { readonly ok: false; readonly error: string };

export function defaultStateRoot(): string {
  return process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), "nexora-stage2-state");
}

/** Shared `--state-dir` parsing for the read-only command skeletons. */
export function parseStateDirArgs(args: readonly string[]): CommandArgs {
  let stateRoot = defaultStateRoot();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--state-dir") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: "--state-dir requires a valid value" };
      stateRoot = value;
    } else {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
  }
  return { ok: true, stateRoot: path.resolve(stateRoot) };
}

/** Single-line machine-readable output shared by the skeletons. */
export function writeReport(io: CommandIo, report: { readonly type: string; readonly [key: string]: unknown }): void {
  io.stdout.write(`${JSON.stringify({ protocol: "nexora.public.draft", version: 0, ...report })}\n`);
}

export const minNodeVersion = "22.13.1";

export function nodeVersionSatisfies(version: string, minimum = minNodeVersion): boolean {
  const parse = (value: string): number[] => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [major = 0, minor = 0, patch = 0] = parse(version);
  const [minMajor = 0, minMinor = 0, minPatch = 0] = parse(minimum);
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}
