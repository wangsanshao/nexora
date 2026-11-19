import { hashText } from "../../domain/canonical-hash.js";
import { deepFreeze } from "../../domain/json-value.js";
import type { CapturedContextFragment } from "../../domain/step-snapshot.js";
import {
  readUserRuleDirectory,
  type UserRuleDirectoryResult,
} from "../../adapters/context/user-rule-directory.js";
import { readUserRuleFile, type UserRuleReadResult } from "../../adapters/context/user-rule-file.js";
import type { Logger } from "../../ports/logger.js";

/**
 * ContextAssembler (Phase 1, ADR-0051): resolves standing context fragments
 * once at the start of a Turn and freezes them, so the synchronous
 * `StepSnapshotMaterialSource` can read them on every Step without doing I/O
 * and without ever observing a mid-Turn source change.
 *
 * Phase 1 covers the user-layer standing instructions as two distinct sources:
 *
 * - the rules directory `<home>/.nexora/rules/*.md` — one fragment per file,
 *   priority 90, keyed `rule:user:<file-name>`;
 * - the project-instructions file `<home>/.nexora/AGENTS.md` — a single
 *   fragment, priority 100, keyed `rule:user:AGENTS.md`.
 *
 * The project layer (`<workspace>/.nexora/...`) is deliberately not read: it
 * needs project trust (ADR-0016), which is a separate, later phase.
 */

export const USER_RULE_FRAGMENT_KEY = "rule:user:AGENTS.md";

/**
 * Standing instructions form the stable, cacheable prompt prefix, so they use a
 * priority band strictly below `COMPACTION_SUMMARY_FRAGMENT_PRIORITY` (1000).
 * The compaction summary follows the instructions and the conversation follows
 * both. Individual rules from the rules directory sit just before the
 * `AGENTS.md` project instructions, so the merged order is:
 * rules (90) → AGENTS.md (100) → … → compaction summary (1000).
 */
export const USER_RULE_FRAGMENT_PRIORITY = 100;

/** Rules-directory fragments precede the single AGENTS.md instructions. */
export const RULES_DIRECTORY_FRAGMENT_PRIORITY = 90;

export const RULES_DIRECTORY_FRAGMENT_KEY_PREFIX = "rule:user:";

/** Key for one rules-directory fragment; the file name keeps its `.md` extension. */
export function rulesDirectoryFragmentKey(fileName: string): string {
  return `${RULES_DIRECTORY_FRAGMENT_KEY_PREFIX}${fileName}`;
}

export type UserRuleFileReader = (homeDirectory: string) => UserRuleReadResult;
export type UserRuleDirectoryReader = (homeDirectory: string) => UserRuleDirectoryResult;

export interface ContextAssemblerOptions {
  readonly homeDirectory?: string;
  /** Injectable readers; default to the real bounded file/directory readers. */
  readonly readRuleFile?: UserRuleFileReader;
  readonly readRuleDirectory?: UserRuleDirectoryReader;
  readonly logger?: Logger;
}

export function assembleContextFragments(options: ContextAssemblerOptions = {}): readonly CapturedContextFragment[] {
  if (options.homeDirectory === undefined) {
    // No home means no user rules; callers that want rules pass it explicitly.
    return EMPTY;
  }

  const fragments: CapturedContextFragment[] = [];

  // Rules directory first (priority 90), in filename order.
  const readDirectory = options.readRuleDirectory ?? readUserRuleDirectory;
  const directory = readDirectory(options.homeDirectory);
  for (const reason of directory.skipped) {
    // Operational note only: reason, never content or a path.
    options.logger?.warn("context.rule.skipped", { reason });
  }
  for (const entry of directory.entries) {
    // hashText hashes the NFC form, so normalize once and store what is hashed.
    const content = entry.content.normalize("NFC");
    if (content.length === 0) continue;
    fragments.push({
      key: rulesDirectoryFragmentKey(entry.name),
      role: "system",
      priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
      content,
      contentHash: hashText(content),
    });
  }

  // Project instructions AGENTS.md (priority 100).
  const readFile = options.readRuleFile ?? readUserRuleFile;
  const file = readFile(options.homeDirectory);
  if (file.ok) {
    const content = file.content.normalize("NFC");
    if (content.length > 0) {
      fragments.push({
        key: USER_RULE_FRAGMENT_KEY,
        role: "system",
        priority: USER_RULE_FRAGMENT_PRIORITY,
        content,
        contentHash: hashText(content),
      });
    }
  } else if (file.reason !== "missing") {
    options.logger?.warn("context.rule.skipped", { reason: file.reason });
  }

  if (fragments.length === 0) return EMPTY;
  return deepFreeze(fragments.map((fragment) => deepFreeze(fragment)));
}

const EMPTY: readonly CapturedContextFragment[] = deepFreeze([]);
