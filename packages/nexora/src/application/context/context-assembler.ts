import { hashText } from "../../domain/canonical-hash.js";
import { deepFreeze } from "../../domain/json-value.js";
import type { CapturedContextFragment } from "../../domain/step-snapshot.js";
import {
  readUserRuleDirectory,
  type UserRuleDirectoryResult,
} from "../../adapters/context/user-rule-directory.js";
import { readUserRuleFile, type UserRuleReadResult } from "../../adapters/context/user-rule-file.js";
import { discoverSkills, type SkillScanResult } from "../../adapters/context/skill-directory.js";
import { discoverCommandCatalog } from "../../adapters/commands/discover.js";
import type { CommandCatalog } from "../../application/commands/catalog.js";
import type { Logger } from "../../ports/logger.js";
import {
  buildSkillCatalog,
  detectSkillMentions,
  maximumSkillBodyBytes,
  SKILL_CATALOG_FRAGMENT_KEY,
  SKILL_CATALOG_FRAGMENT_PRIORITY,
  SKILL_EXPLICIT_FRAGMENT_PRIORITY,
  skillExplicitFragmentKey,
  truncateUtf8,
} from "./skill.js";
import {
  buildCommandCatalogFragment,
  COMMAND_CATALOG_FRAGMENT_KEY,
  COMMAND_CATALOG_FRAGMENT_PRIORITY,
} from "./command-catalog.js";

/**
 * ContextAssembler (Phase 1, ADR-0051/0052): resolves standing context
 * fragments once at the start of a Turn and freezes them, so the synchronous
 * `StepSnapshotMaterialSource` can read them on every Step without doing I/O
 * and without ever observing a mid-Turn source change.
 *
 * Phase 1 covers the user layer only:
 *
 * - the rules directory `<home>/.nexora/rules/*.md` — one fragment per file,
 *   priority 90, keyed `rule:user:<name>` (the optional frontmatter `name`, or
 *   the file name when absent);
 * - the project-instructions file `<home>/.nexora/AGENTS.md` — a single
 *   fragment, priority 100, keyed `rule:user:AGENTS.md` (ADR-0051);
 * - the skill catalog plus explicitly mentioned skill bodies
 *   `<home>/.nexora/skills/<name>/SKILL.md` (ADR-0052);
 * - the command catalog `<home>/.nexora/commands/**` and
 *   `<home>/.codex/prompts/*.md` — name, description and path only, never a
 *   body (ADR-0049).
 *
 * The project layer is deliberately not read: it needs project trust
 * (ADR-0016), which is a separate, later phase.
 */

export const USER_RULE_FRAGMENT_KEY = "rule:user:AGENTS.md";

/**
 * Standing instructions form the stable, cacheable prompt prefix, so they use a
 * priority band strictly below `COMPACTION_SUMMARY_FRAGMENT_PRIORITY` (1000).
 * The compaction summary follows the instructions and the conversation follows
 * both. Individual rules from the rules directory sit just before the
 * `AGENTS.md` project instructions, so the merged order is:
 * rules (90) → AGENTS.md (100) → skill catalog (200) → command catalog (250)
 * → skill bodies (300) → compaction summary (1000).
 */
export const USER_RULE_FRAGMENT_PRIORITY = 100;

/** Rules-directory fragments precede the single AGENTS.md instructions. */
export const RULES_DIRECTORY_FRAGMENT_PRIORITY = 90;

export const RULES_DIRECTORY_FRAGMENT_KEY_PREFIX = "rule:user:";

/**
 * Key for one rules-directory fragment: `rule:user:<name>`, where `name` is the
 * resolved rule name (the frontmatter `name` when present, otherwise the file
 * name which keeps its `.md` extension).
 */
export function rulesDirectoryFragmentKey(name: string): string {
  return `${RULES_DIRECTORY_FRAGMENT_KEY_PREFIX}${name}`;
}

export type UserRuleFileReader = (homeDirectory: string) => UserRuleReadResult;

export type UserRuleDirectoryReader = (homeDirectory: string) => UserRuleDirectoryResult;

export type SkillDiscoverer = (homeDirectory: string) => SkillScanResult;

export type CommandDiscoverer = (homeDirectory: string) => CommandCatalog;

export interface ContextAssemblerOptions {
  readonly homeDirectory?: string;
  /** This Turn's user text, used for `$name` skill mention detection (ADR-0052). */
  readonly prompt?: string;
  /** Injectable readers/discoverer; default to the real bounded readers. */
  readonly readRuleFile?: UserRuleFileReader;
  readonly readRuleDirectory?: UserRuleDirectoryReader;
  readonly discoverSkills?: SkillDiscoverer;
  readonly discoverCommands?: CommandDiscoverer;
  readonly logger?: Logger;
}

export function assembleContextFragments(options: ContextAssemblerOptions = {}): readonly CapturedContextFragment[] {
  if (options.homeDirectory === undefined) {
    // No home means no user rules or skills; callers that want them pass it explicitly.
    return EMPTY;
  }

  const logger = options.logger;
  const fragments: CapturedContextFragment[] = [];

  // Rules directory first (priority 90), in filename order.
  const readDirectory = options.readRuleDirectory ?? readUserRuleDirectory;
  const directory = readDirectory(options.homeDirectory);
  for (const reason of directory.skipped) {
    // Operational note only: reason, never content or a path.
    logger?.warn("context.rule.skipped", { reason });
  }
  const seenRuleKeys = new Set<string>();
  for (const entry of directory.entries) {
    // hashText hashes the NFC form, so normalize once and store what is hashed.
    const content = entry.content.normalize("NFC");
    if (content.length === 0) continue;
    const key = rulesDirectoryFragmentKey(entry.name);
    if (key === USER_RULE_FRAGMENT_KEY) {
      // A rule named `AGENTS.md` collides with the project-instructions fragment.
      logger?.warn("context.rule.name_conflict", { name: entry.name, reason: "reserved" });
      continue;
    }
    if (seenRuleKeys.has(key)) {
      // Two rules resolved to the same final key: the first by file name wins.
      logger?.warn("context.rule.name_conflict", { name: entry.name, reason: "duplicate" });
      continue;
    }
    seenRuleKeys.add(key);
    fragments.push(makeFragment(key, RULES_DIRECTORY_FRAGMENT_PRIORITY, content));
  }

  // Project instructions AGENTS.md (priority 100).
  const readFile = options.readRuleFile ?? readUserRuleFile;
  const file = readFile(options.homeDirectory);
  if (file.ok) {
    const content = file.content.normalize("NFC");
    if (content.length > 0) {
      fragments.push(makeFragment(USER_RULE_FRAGMENT_KEY, USER_RULE_FRAGMENT_PRIORITY, content));
    }
  } else if (file.reason !== "missing") {
    logger?.warn("context.rule.skipped", { reason: file.reason });
  }

  // Skill catalog (priority 200) and explicitly mentioned skill bodies (300).
  const discover = options.discoverSkills ?? discoverSkills;
  const scan = discover(options.homeDirectory);
  for (const reason of scan.skipped) {
    logger?.warn("context.skill.skipped", { reason });
  }

  const skills = scan.skills;
  for (const skill of skills) {
    // A disabled skill is a valid, intentional off-switch: log name + reason
    // only (never a path or body) so operators can see which skill is off.
    if (!skill.enabled) {
      logger?.warn("context.skill.disabled", { name: skill.name, reason: "disabled" });
    }
  }
  const catalog = buildSkillCatalog(skills);
  if (catalog.content.length > 0) {
    fragments.push(makeFragment(SKILL_CATALOG_FRAGMENT_KEY, SKILL_CATALOG_FRAGMENT_PRIORITY, catalog.content.normalize("NFC")));
  }
  if (catalog.truncatedDescriptions > 0 || catalog.omittedSkills > 0) {
    logger?.warn("context.skill.catalog.trimmed", {
      truncatedDescriptions: catalog.truncatedDescriptions,
      omittedSkills: catalog.omittedSkills,
    });
  }

  // Command catalog (priority 250): name + description + path, no bodies.
  const discoverCommands = options.discoverCommands ?? discoverCommandCatalog;
  const commandCatalog = discoverCommands(options.homeDirectory);
  const commandFragment = buildCommandCatalogFragment(commandCatalog.commands);
  if (commandFragment.length > 0) {
    fragments.push(makeFragment(COMMAND_CATALOG_FRAGMENT_KEY, COMMAND_CATALOG_FRAGMENT_PRIORITY, commandFragment.normalize("NFC")));
  }

  if (options.prompt !== undefined) {
    for (const name of detectSkillMentions(options.prompt, skills)) {
      const skill = skills.find((candidate) => candidate.name === name);
      if (skill === undefined) continue;
      const body = skill.body.normalize("NFC");
      const truncated = truncateUtf8(body, maximumSkillBodyBytes);
      if (truncated.truncated) {
        logger?.warn("context.skill.body.truncated", { name });
      }
      fragments.push(makeFragment(
        skillExplicitFragmentKey(name),
        SKILL_EXPLICIT_FRAGMENT_PRIORITY,
        `<skill>\n${truncated.text}\n</skill>`,
      ));
    }
  }

  if (fragments.length === 0) return EMPTY;
  return deepFreeze(fragments.map((fragment) => deepFreeze(fragment)));
}

function makeFragment(key: string, priority: number, content: string): CapturedContextFragment {
  return {
    key,
    role: "system",
    priority,
    content,
    contentHash: hashText(content),
  } satisfies CapturedContextFragment;
}

const EMPTY: readonly CapturedContextFragment[] = deepFreeze([]);
