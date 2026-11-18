import { lstatSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";

import { configurationHome } from "../config/config-files.js";
import { BoundedReadError, decodeStrictUtf8, optionalStat, readCheckedFile } from "../fs/bounded-file.js";

/**
 * Reads the single user-layer rule file `<home>/.nexora/AGENTS.md` (ADR-0051).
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

/**
 * Single-file byte ceiling (ADR-0051). Chosen to match the Codex project-file
 * default (`project_doc_max_bytes = 32768`) and the runtime `maxFragmentBytes`
 * (32 KiB), so a rule that fits the file limit also fits one snapshot fragment.
 * A file above this limit is skipped whole, never truncated.
 */
export const maximumUserRuleFileBytes = 32 * 1_024;

export type UserRuleReadFailure =
  | "missing"
  | "too_large"
  | "not_utf8"
  | "not_regular_file"
  | "unsafe_file"
  | "unreadable";

export type UserRuleReadResult =
  | { readonly ok: true; readonly content: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: UserRuleReadFailure };

class UserRuleFileError extends Error {
  constructor(readonly reason: UserRuleReadFailure) {
    super(reason);
    this.name = "UserRuleFileError";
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

/**
 * Resolves the user rule file path, or null when the home directory cannot be
 * resolved (missing, unsafe, or not a user-owned directory).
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
    let before: Stats;
    if (entry.isSymbolicLink()) {
      // A leaf symlink is resolved once, like commands/discover.ts, but only to
      // a regular file; a symlink to a directory is never opened.
      const resolved = realpathSync(filePath);
      before = lstatSync(resolved);
      if (before.isDirectory()) return { ok: false, reason: "not_regular_file" };
      target = resolved;
    } else if (!entry.isFile()) {
      return { ok: false, reason: "not_regular_file" };
    } else {
      before = entry;
    }

    const bytes = readCheckedFile(target, before, (stat) => {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new UserRuleFileError("not_regular_file");
      if (stat.size > maximumUserRuleFileBytes) throw new UserRuleFileError("too_large");
      if (!ownedAndNotWorldWritable(stat)) throw new UserRuleFileError("unsafe_file");
    });

    let content: string;
    try {
      content = decodeStrictUtf8(bytes);
    } catch {
      return { ok: false, reason: "not_utf8" };
    }
    return { ok: true, content, bytes: bytes.length };
  } catch (error) {
    if (error instanceof UserRuleFileError) return { ok: false, reason: error.reason };
    // Changed while being read, vanished, permission denied, or O_NOFOLLOW tripped on a swapped link.
    if (error instanceof BoundedReadError) return { ok: false, reason: "unreadable" };
    return { ok: false, reason: "unreadable" };
  }
}
