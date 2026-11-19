import { lstatSync, opendirSync, type Stats } from "node:fs";
import path from "node:path";

import {
  maximumSkillFileBytes,
  maximumSkills,
  parseSkillMarkdown,
  type DiscoveredSkill,
  type SkillSkipReason,
} from "../../application/context/skill.js";
import { assertConfigDirectory, configurationHome } from "../config/config-files.js";
import { decodeStrictUtf8, optionalStat, readCheckedFile } from "../fs/bounded-file.js";

/**
 * Discovers user-layer skills at `<home>/.nexora/skills/<name>/SKILL.md`
 * (ADR-0052). One directory per skill, identified by its `SKILL.md`; nothing
 * else in a skill directory is read.
 *
 * Bounded and revalidated like commands/discover.ts and the rule reader
 * (ADR-0049/0051): the skills root and each skill directory must be real,
 * user-owned, non-world-writable directories (a symlink is never followed at
 * either level); each SKILL.md is a regular file, strict UTF-8, ≤
 * `maximumSkillFileBytes`, compared before opening, on the descriptor and after
 * reading. Unlike the rule file, a symlinked SKILL.md is skipped rather than
 * followed, because a skill is a compound identity (directory + file) and a
 * leaf link would let one directory alias another's body.
 *
 * Every failure is a reason code; nothing here throws to its caller for a bad
 * entry, no diagnostic carries a path or content, and a missing or unreadable
 * skills directory is simply no skills (never a Turn failure).
 */

/** Directory entries examined in the skills root before the scan stops (mirrors commands). */
export const maximumScannedSkillEntries = 2048;

export interface SkillScanResult {
  readonly skills: readonly DiscoveredSkill[];
  readonly skipped: readonly SkillSkipReason[];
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

/** Skipped without being opened: dotfiles and the usual editor leftovers. */
function isHiddenOrBackup(name: string): boolean {
  return name.startsWith(".") || name.endsWith("~") || /\.(?:swp|swo|bak|tmp|orig)$/u.test(name);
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
  return { names: names.sort(), limited };
}

type LoadSkillResult =
  | { readonly ok: true; readonly skill: DiscoveredSkill }
  | { readonly ok: false; readonly code: SkillSkipReason }
  | null;

class SkillFileError extends Error {
  constructor(readonly code: SkillSkipReason) {
    super(code);
    this.name = "SkillFileError";
  }
}

/**
 * Reads and parses a single skill's SKILL.md. `null` means "not a skill here"
 * (no SKILL.md) and is skipped silently; a failure code means the skill was
 * found but could not be used and is recorded.
 */
function loadSkillFile(directory: string, fallbackName: string): LoadSkillResult {
  try {
    const filePath = path.join(directory, "SKILL.md");
    const entry = optionalStat(filePath);
    if (entry === null) return null;
    if (!entry.isFile() || entry.isSymbolicLink()) return { ok: false, code: "not_regular_file" };

    const bytes = readCheckedFile(filePath, entry, (stat) => {
      if (!stat.isFile() || stat.isSymbolicLink()) throw new SkillFileError("not_regular_file");
      if (stat.size > maximumSkillFileBytes) throw new SkillFileError("too_large");
      if (!ownedAndNotWorldWritable(stat)) throw new SkillFileError("unreadable");
    });

    let text: string;
    try {
      text = decodeStrictUtf8(bytes);
    } catch {
      return { ok: false, code: "not_utf8" };
    }
    const parsed = parseSkillMarkdown(text, fallbackName);
    if (!parsed.ok) return { ok: false, code: parsed.code };
    return { ok: true, skill: parsed.value };
  } catch (error) {
    if (error instanceof SkillFileError) return { ok: false, code: error.code };
    // Changed while being read, vanished, permission denied, or O_NOFOLLOW tripped.
    return { ok: false, code: "unreadable" };
  }
}

export function discoverSkills(homeDirectory: string): SkillScanResult {
  let skillsRoot: string;
  try {
    const home = configurationHome(homeDirectory);
    const nexora = path.join(home, ".nexora");
    if (optionalStat(nexora) === null) return { skills: [], skipped: [] };
    // The user config directory is private by contract (0700, owned by the user).
    assertConfigDirectory(nexora, true);
    const root = path.join(nexora, "skills");
    if (optionalStat(root) === null) return { skills: [], skipped: [] };
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !ownedAndNotWorldWritable(stat)) {
      return { skills: [], skipped: [] };
    }
    skillsRoot = root;
  } catch {
    // An unresolvable or unreadable home/skills directory is simply no skills.
    return { skills: [], skipped: [] };
  }

  const skills: DiscoveredSkill[] = [];
  const skipped: SkillSkipReason[] = [];
  const budget = { remaining: maximumScannedSkillEntries };
  const listing = listDirectory(skillsRoot, budget);
  if (listing.limited) skipped.push("scan_limit_reached");
  for (const name of listing.names) {
    if (isHiddenOrBackup(name)) continue;
    let stat: Stats;
    try {
      stat = lstatSync(path.join(skillsRoot, name));
    } catch {
      skipped.push("unreadable");
      continue;
    }
    if (stat.isSymbolicLink()) {
      skipped.push("symlink_directory");
      continue;
    }
    if (!stat.isDirectory()) continue; // a stray file in skills/ is not a skill
    if (!ownedAndNotWorldWritable(stat)) {
      skipped.push("unreadable");
      continue;
    }
    if (skills.length >= maximumSkills) {
      skipped.push("skill_limit_reached");
      break;
    }
    const loaded = loadSkillFile(path.join(skillsRoot, name), name);
    if (loaded === null) continue;
    if (loaded.ok) skills.push(loaded.skill);
    else skipped.push(loaded.code);
  }
  return { skills, skipped };
}
