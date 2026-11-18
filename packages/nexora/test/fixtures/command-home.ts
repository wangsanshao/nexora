import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * A throwaway home directory laid out like a real one: a private `~/.nexora`
 * with a `commands` directory, and a `~/.codex/prompts` directory. Tests never
 * touch the developer's real home.
 */
export interface CommandHome {
  readonly root: string;
  readonly home: string;
  /** `<home>/.nexora/commands` */
  readonly user: string;
  /** `<home>/.codex/prompts` */
  readonly compat: string;
}

const created: string[] = [];

export function cleanupCommandHomes(): void {
  for (const root of created.splice(0)) rmSync(root, { recursive: true, force: true });
}

export function makeCommandHome(): CommandHome {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-commands-"));
  created.push(root);
  const home = path.join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const user = path.join(home, ".nexora", "commands");
  mkdirSync(user, { recursive: true, mode: 0o700 });
  const compat = path.join(home, ".codex", "prompts");
  mkdirSync(compat, { recursive: true, mode: 0o755 });
  chmodSync(path.join(home, ".nexora"), 0o700);
  chmodSync(path.join(home, ".codex"), 0o755);
  chmodSync(compat, 0o755);
  return { root, home, user, compat };
}

/** Writes `content` below `directory`, creating parents, and returns the file path. */
export function putCommandFile(directory: string, relative: string, content: string | Buffer, mode = 0o644): string {
  const file = path.join(directory, relative);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
  return file;
}

const samplesDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), "codex-prompts");

/**
 * Copies the four real `~/.codex/prompts` samples (kept in this repository as a
 * fixture) into `directory`, so tests exercise their actual content without
 * reading the real home.
 */
export function installCodexPromptSamples(directory: string): readonly string[] {
  const names = readdirSync(samplesDirectory).filter((name) => name.endsWith(".md")).sort();
  for (const name of names) putCommandFile(directory, name, readFileSync(path.join(samplesDirectory, name)));
  return names;
}

export function readCodexPromptSample(name: string): string {
  return readFileSync(path.join(samplesDirectory, name), "utf8");
}
