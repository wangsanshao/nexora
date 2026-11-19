import { lstatSync, opendirSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";

import { commandLimits } from "../../application/commands/limits.js";
import { commandNameFromRelativePath, validateCommandName } from "../../application/commands/name.js";
import { parseCommandFile, type ParsedCommandFile } from "../../application/commands/parse.js";
import {
  buildCommandCatalog,
  type CommandCandidate,
  type CommandCatalog,
  type CommandDiagnostic,
  type CommandDiagnosticCode,
} from "../../application/commands/catalog.js";
import { assertConfigDirectory, configurationHome } from "../config/config-files.js";
import { BoundedReadError, decodeStrictUtf8, optionalStat, readCheckedFile } from "../fs/bounded-file.js";

/**
 * Finds and reads custom command files.
 *
 * Two layers are read, both owned by the current user:
 * - `user`:   `<home>/.nexora/commands/**\/*.md`, subdirectories become `:` in the name
 * - `compat`: `<home>/.codex/prompts/*.md`, first level only
 *
 * No project layer is read here (ADR-0049); a repository can not put a file in
 * front of the model by being opened.
 *
 * Every failure is a diagnostic code for one entry. Nothing in this module
 * throws to its caller for a bad file, and no diagnostic carries a path, a file
 * name that did not pass name validation, or file content.
 *
 * Rules, per entry:
 * - hidden (`.x`) and backup (`x~`, `.swp`, `.bak`, `.tmp`) entries are skipped silently, and
 *   other non-`.md` files are skipped with a `not_markdown` diagnostic;
 * - directories are never followed through a link, and nothing is read below
 *   the third name segment;
 * - a file may be a symlink (dotfiles setups), but only to a regular file the
 *   current user owns that is not world-writable; devices, FIFOs, sockets and
 *   directories are never opened;
 * - at most `maxFileBytes`, strict UTF-8, no NUL;
 * - the file is compared before opening, on the descriptor and after reading.
 */

export type CommandSourceLayer = "user" | "compat";

export interface CommandRoot {
  readonly layer: CommandSourceLayer;
  /** Real path of the layer directory. */
  readonly directory: string;
  /** False for compat: only the first level is read. */
  readonly recursive: boolean;
}

export class CommandFileError extends Error {
  readonly code: CommandDiagnosticCode;

  constructor(code: CommandDiagnosticCode) {
    super(code);
    this.name = "CommandFileError";
    this.code = code;
  }
}

const isPosix = process.platform !== "win32";

function currentUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** Owned by this user and not writable by everyone; trivially true on Windows, where ACLs apply. */
function ownedAndNotWorldWritable(stat: Stats): boolean {
  if (!isPosix) return true;
  const uid = currentUid();
  if (uid === null || stat.uid !== uid) return false;
  return (stat.mode & 0o002) === 0;
}

function assertOwnedDirectory(stat: Stats): void {
  if (!stat.isDirectory() || stat.isSymbolicLink() || !ownedAndNotWorldWritable(stat)) throw new CommandFileError("layer_unavailable");
}

/** A real directory the user owns; a link at the layer root itself is followed once. */
function resolveRootDirectory(directory: string): string | null {
  if (optionalStat(directory) === null) return null;
  const real = realpathSync(directory);
  assertOwnedDirectory(lstatSync(real));
  return real;
}

export interface ResolvedRoots {
  readonly roots: readonly CommandRoot[];
  readonly diagnostics: readonly CommandDiagnostic[];
}

export function resolveCommandRoots(options: { readonly homeDirectory?: string; readonly codexPrompts: boolean }): ResolvedRoots {
  const diagnostics: CommandDiagnostic[] = [];
  const roots: CommandRoot[] = [];
  let home: string;
  try {
    home = configurationHome(options.homeDirectory);
  } catch {
    diagnostics.push({ code: "layer_unavailable", layer: "user" });
    if (options.codexPrompts) diagnostics.push({ code: "layer_unavailable", layer: "compat" });
    return { roots, diagnostics };
  }

  try {
    const nexora = path.join(home, ".nexora");
    if (optionalStat(nexora) !== null) {
      // The user config directory is private by contract (0700, owned by the user).
      assertConfigDirectory(nexora, true);
      const directory = resolveRootDirectory(path.join(nexora, "commands"));
      if (directory !== null) roots.push({ layer: "user", directory, recursive: true });
    }
  } catch {
    diagnostics.push({ code: "layer_unavailable", layer: "user" });
  }

  if (options.codexPrompts) {
    try {
      const codex = path.join(home, ".codex");
      if (optionalStat(codex) !== null) {
        // `~/.codex` is another tool's directory: it must be ours and not world-writable, not 0700.
        assertOwnedDirectory(lstatSync(realpathSync(codex)));
        const directory = resolveRootDirectory(path.join(codex, "prompts"));
        if (directory !== null) roots.push({ layer: "compat", directory, recursive: false });
      }
    } catch {
      diagnostics.push({ code: "layer_unavailable", layer: "compat" });
    }
  }
  return { roots, diagnostics };
}

/** Skipped without being opened: dotfiles and the usual editor leftovers. */
function isHiddenOrBackup(name: string): boolean {
  return name.startsWith(".") || name.endsWith("~") || /\.(?:swp|swo|bak|tmp|orig)$/u.test(name);
}

export type LoadedCommandFile =
  | { readonly ok: true; readonly parsed: ParsedCommandFile; readonly sourceBytes: number }
  | { readonly ok: false; readonly code: CommandDiagnosticCode };

function readSource(filePath: string): { readonly text: string; readonly bytes: number } {
  try {
    const before = lstatSync(filePath);
    const bytes = readCheckedFile(filePath, before, (stat) => {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new CommandFileError("not_regular_file");
      if (stat.size > commandLimits.maxFileBytes) throw new CommandFileError("file_too_large");
      if (!ownedAndNotWorldWritable(stat)) throw new CommandFileError("unsafe_file");
    });
    let text: string;
    try {
      text = decodeStrictUtf8(bytes);
    } catch {
      throw new CommandFileError("not_utf8");
    }
    return { text, bytes: bytes.length };
  } catch (error) {
    if (error instanceof CommandFileError) throw error;
    // Changed while being read, vanished, permission denied, or O_NOFOLLOW tripped on a swapped link.
    if (error instanceof BoundedReadError) throw new CommandFileError("unreadable");
    throw new CommandFileError("unreadable");
  }
}

/**
 * Reads the command at `relativePath` below `root`, re-checking every
 * directory on the way. Used both by the scan and at the moment a command runs,
 * so what is expanded is what is on disk now, under the same rules.
 */
export function loadCommandFile(root: CommandRoot, relativePath: string): LoadedCommandFile {
  try {
    assertOwnedDirectory(lstatSync(root.directory));
    const parts = relativePath.split("/");
    let current = root.directory;
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new CommandFileError("symlink_directory");
      if (!stat.isDirectory() || !ownedAndNotWorldWritable(stat)) throw new CommandFileError("unsafe_file");
    }
    let target = path.join(current, parts.at(-1)!);
    const entry = lstatSync(target);
    if (entry.isSymbolicLink()) {
      target = realpathSync(target);
      const resolved = lstatSync(target);
      if (resolved.isDirectory()) throw new CommandFileError("symlink_directory");
      if (!resolved.isFile()) throw new CommandFileError("not_regular_file");
    } else if (entry.isDirectory()) {
      throw new CommandFileError("not_regular_file");
    }
    const source = readSource(target);
    const parsed = parseCommandFile(source.text);
    if (!parsed.ok) return { ok: false, code: parsed.code };
    return { ok: true, parsed: parsed.value, sourceBytes: source.bytes };
  } catch (error) {
    return { ok: false, code: error instanceof CommandFileError ? error.code : "unreadable" };
  }
}

export interface ScanResult {
  readonly candidates: readonly (CommandCandidate & { readonly relativePath: string })[];
  readonly diagnostics: readonly CommandDiagnostic[];
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Name entries of one directory, never holding more than the remaining budget. */
function listDirectory(directory: string, budget: { remaining: number }): { readonly names: string[]; readonly limited: boolean } {
  const handle = opendirSync(directory);
  const names: string[] = [];
  let limited = false;
  try {
    for (;;) {
      const entry = handle.readSync();
      if (entry === null) break;
      if (budget.remaining <= 0) {
        limited = true;
        break;
      }
      budget.remaining -= 1;
      names.push(entry.name);
    }
  } finally {
    handle.closeSync();
  }
  return { names: names.sort(compareNames), limited };
}

export function scanCommandRoot(root: CommandRoot): ScanResult {
  const candidates: (CommandCandidate & { readonly relativePath: string })[] = [];
  const diagnostics: CommandDiagnostic[] = [];
  const budget = { remaining: commandLimits.maxScannedEntriesPerLayer };
  const maxDirectoryDepth = commandLimits.maxNameSegments - 1;
  const skip = (code: CommandDiagnosticCode, name?: string): void => {
    diagnostics.push({ code, layer: root.layer, ...(name === undefined ? {} : { name }) });
  };
  // Breadth-first with names sorted inside each directory, so the result does not depend on readdir order.
  const pending: { readonly prefix: string; readonly depth: number }[] = [{ prefix: "", depth: 0 }];
  while (pending.length > 0) {
    const { prefix, depth } = pending.shift()!;
    let listing: { readonly names: string[]; readonly limited: boolean };
    try {
      listing = listDirectory(prefix === "" ? root.directory : path.join(root.directory, ...prefix.split("/")), budget);
    } catch {
      skip("unreadable");
      continue;
    }
    if (listing.limited) skip("scan_limit_reached");
    const subdirectories: string[] = [];
    for (const name of listing.names) {
      // Silent: `.DS_Store` and editor leftovers are not something to report.
      if (isHiddenOrBackup(name)) continue;
      const relativePath = prefix === "" ? name : `${prefix}/${name}`;
      let stat: Stats;
      try {
        stat = lstatSync(path.join(root.directory, ...relativePath.split("/")));
      } catch {
        skip("unreadable");
        continue;
      }
      if (stat.isDirectory()) {
        if (!root.recursive) continue;
        if (!validateCommandName(name).ok) skip("invalid_name");
        else if (depth >= maxDirectoryDepth) skip("too_deep");
        else subdirectories.push(relativePath);
        continue;
      }
      const named = commandNameFromRelativePath(relativePath);
      if (!named.ok) {
        skip(named.code);
        continue;
      }
      if (candidates.length >= commandLimits.maxCommandsPerLayer) {
        skip("layer_limit_reached");
        return { candidates, diagnostics };
      }
      const loaded = loadCommandFile(root, relativePath);
      if (!loaded.ok) {
        skip(loaded.code, named.name);
        continue;
      }
      candidates.push({ ...loaded.parsed, layer: root.layer, name: named.name, sourceBytes: loaded.sourceBytes, relativePath });
    }
    for (const subdirectory of subdirectories) pending.push({ prefix: subdirectory, depth: depth + 1 });
    if (listing.limited) break;
  }
  return { candidates, diagnostics };
}

/**
 * Discovers and merges the user and compat command layers into one catalog for
 * the standing context fragment (ADR-0049). Reads both layers (the compat layer
 * is on by default; the context assembler does not thread the `codexPrompts`
 * toggle), never the project layer, and uses no built-ins: every entry in the
 * result is a custom command file.
 */
export function discoverCommandCatalog(homeDirectory: string): CommandCatalog {
  const resolved = resolveCommandRoots({ homeDirectory, codexPrompts: true });
  const candidates: CommandCandidate[] = [];
  const diagnostics: CommandDiagnostic[] = [...resolved.diagnostics];
  for (const root of resolved.roots) {
    const result = scanCommandRoot(root);
    diagnostics.push(...result.diagnostics);
    for (const { relativePath, ...candidate } of result.candidates) {
      candidates.push(candidate);
    }
  }
  return buildCommandCatalog({ builtinNames: [], candidates, discoveryDiagnostics: diagnostics });
}
