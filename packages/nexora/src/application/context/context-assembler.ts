import { hashText } from "../../domain/canonical-hash.js";
import { deepFreeze } from "../../domain/json-value.js";
import type { CapturedContextFragment } from "../../domain/step-snapshot.js";
import { readUserRuleFile, type UserRuleReadResult } from "../../adapters/context/user-rule-file.js";
import { discoverSkills, type SkillScanResult } from "../../adapters/context/skill-directory.js";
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

/**
 * ContextAssembler (Phase 1, ADR-0051/0052): resolves standing context
 * fragments once at the start of a Turn and freezes them, so the synchronous
 * `StepSnapshotMaterialSource` can read them on every Step without doing I/O
 * and without ever observing a mid-Turn source change.
 *
 * Phase 1 covers the user layer only: the rule file
 * `<home>/.nexora/AGENTS.md` (ADR-0051) and the skill catalog plus explicitly
 * mentioned skill bodies `<home>/.nexora/skills/<name>/SKILL.md` (ADR-0052).
 * The project layer is deliberately not read: it needs project trust
 * (ADR-0016), which is a separate, later phase.
 */

export const USER_RULE_FRAGMENT_KEY = "rule:user:AGENTS.md";

/**
 * Standing instructions form the stable, cacheable prompt prefix, so they use a
 * priority band strictly below `COMPACTION_SUMMARY_FRAGMENT_PRIORITY` (1000).
 * The compaction summary follows the rules and the conversation follows both.
 */
export const USER_RULE_FRAGMENT_PRIORITY = 100;

export type UserRuleFileReader = (homeDirectory: string) => UserRuleReadResult;
export type SkillDiscoverer = (homeDirectory: string) => SkillScanResult;

export interface ContextAssemblerOptions {
  readonly homeDirectory?: string;
  /** This Turn's user text, used for `$name` skill mention detection (ADR-0052). */
  readonly prompt?: string;
  /** Injectable reader; defaults to the real bounded file reader. */
  readonly readRuleFile?: UserRuleFileReader;
  /** Injectable discoverer; defaults to the real bounded directory scanner. */
  readonly discoverSkills?: SkillDiscoverer;
  readonly logger?: Logger;
}

export function assembleContextFragments(options: ContextAssemblerOptions = {}): readonly CapturedContextFragment[] {
  if (options.homeDirectory === undefined) {
    // No home means no user rules or skills; callers that want them pass it explicitly.
    return EMPTY;
  }
  const logger = options.logger;
  const fragments: CapturedContextFragment[] = [];

  const read = options.readRuleFile ?? readUserRuleFile;
  const ruleResult = read(options.homeDirectory);
  if (ruleResult.ok) {
    // hashText hashes the NFC form, so normalize once and store what is hashed.
    const content = ruleResult.content.normalize("NFC");
    if (content.length > 0) {
      fragments.push(makeFragment(USER_RULE_FRAGMENT_KEY, USER_RULE_FRAGMENT_PRIORITY, content));
    }
  } else if (ruleResult.reason !== "missing") {
    // Operational note only: key + reason, never content or path.
    logger?.warn("context.rule.skipped", { reason: ruleResult.reason });
  }

  const discover = options.discoverSkills ?? discoverSkills;
  const scan = discover(options.homeDirectory);
  for (const reason of scan.skipped) {
    logger?.warn("context.skill.skipped", { reason });
  }

  const skills = scan.skills;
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
