import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import { configurationHome } from "../config/config-files.js";
import { optionalStat } from "../fs/bounded-file.js";
import { readRuleFileBytes, type UserRuleReadResult } from "./rule-file-read.js";

/**
 * Reads the single user-layer project-instructions file `<home>/.nexora/AGENTS.md`
 * (ADR-0051).
 *
 * The file is trusted by default because it lives in the user's private
 * `~/.nexora` directory and is owned by the current user. It may be a symlink
 * (dotfiles setups) but only to a regular file the current user owns and that
 * is not world-writable; devices, FIFOs, sockets and directories are never
 * opened. Reading is bounded (size and bytes) and revalidated before opening,
 * on the descriptor and after reading (bounded-file.ts), and requires strict
 * UTF-8.
 *
 * Every failure is a reason code, never a throw to the caller: a bad or missing
 * rule file must never fail a Turn (it only means no rule fragment is injected).
 */

export const userRuleFileName = "AGENTS.md";

export { maximumUserRuleFileBytes } from "./rule-file-read.js";
export type { UserRuleReadFailure, UserRuleReadResult } from "./rule-file-read.js";

/**
 * Resolves the project-instructions file path, or null when the home directory
 * cannot be resolved (missing, unsafe, or not a user-owned directory).
 */
export function userRuleFilePath(homeDirectory: string): string | null {
  try {
    const home = configurationHome(homeDirectory);
    return path.join(home, ".nexora", userRuleFileName);
  } catch {
    return null;
  }
}

export function readUserRuleFile(homeDirectory: string): UserRuleReadResult {
  const filePath = userRuleFilePath(homeDirectory);
  if (filePath === null) return { ok: false, reason: "missing" };
  try {
    const entry = optionalStat(filePath);
    if (entry === null) return { ok: false, reason: "missing" };

    let target = filePath;
    let before = entry;
    if (entry.isSymbolicLink()) {
      // A leaf symlink is resolved once, like commands/discover.ts, but only to
      // a regular file; a symlink to a directory is never opened.
      const resolved = realpathSync(filePath);
      before = lstatSync(resolved);
      if (before.isDirectory()) return { ok: false, reason: "not_regular_file" };
      target = resolved;
    } else if (!entry.isFile()) {
      return { ok: false, reason: "not_regular_file" };
    }

    return readRuleFileBytes(target, before);
  } catch {
    // The link target vanished, permission was denied, or the home changed mid-read.
    return { ok: false, reason: "unreadable" };
  }
}
