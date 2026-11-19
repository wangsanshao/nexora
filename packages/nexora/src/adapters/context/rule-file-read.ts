import { type Stats } from "node:fs";

import { BoundedReadError, decodeStrictUtf8, readCheckedFile } from "../fs/bounded-file.js";

/**
 * Shared bounded-read primitives for the user-layer rule sources (ADR-0051):
 * the single project-instructions file `AGENTS.md` and the `rules/*.md`
 * directory. Both are trusted because they live in the user's private
 * `~/.nexora` directory and are owned by the current user. They share one byte
 * ceiling and one "skip whole, never truncate" failure model: a bad rule file
 * must never fail a Turn, it only means that rule fragment is not injected.
 */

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

class RuleFileError extends Error {
  constructor(readonly reason: UserRuleReadFailure) {
    super(reason);
    this.name = "RuleFileError";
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
 * Reads a rule file whose resolved path (`target`) and `lstat` result are
 * already known. The caller resolves leaf symlinks (or rejects them) before
 * calling. Reading is bounded (size and bytes) and revalidated before opening,
 * on the descriptor and after reading (bounded-file.ts), and requires strict
 * UTF-8. Every failure is a reason code, never a throw to the caller.
 */
export function readRuleFileBytes(target: string, before: Stats): UserRuleReadResult {
  try {
    const bytes = readCheckedFile(target, before, (stat) => {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new RuleFileError("not_regular_file");
      if (stat.size > maximumUserRuleFileBytes) throw new RuleFileError("too_large");
      if (!ownedAndNotWorldWritable(stat)) throw new RuleFileError("unsafe_file");
    });
    let content: string;
    try {
      content = decodeStrictUtf8(bytes);
    } catch {
      return { ok: false, reason: "not_utf8" };
    }
    return { ok: true, content, bytes: bytes.length };
  } catch (error) {
    if (error instanceof RuleFileError) return { ok: false, reason: error.reason };
    // Changed while being read, vanished, permission denied, or O_NOFOLLOW tripped on a swapped link.
    if (error instanceof BoundedReadError) return { ok: false, reason: "unreadable" };
    return { ok: false, reason: "unreadable" };
  }
}
