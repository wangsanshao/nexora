import { hashText } from "../../domain/canonical-hash.js";
import { deepFreeze } from "../../domain/json-value.js";
import type { CapturedContextFragment } from "../../domain/step-snapshot.js";
import { readUserRuleFile, type UserRuleReadResult } from "../../adapters/context/user-rule-file.js";
import type { Logger } from "../../ports/logger.js";

/**
 * ContextAssembler (Phase 1, ADR-0051): resolves standing context fragments
 * once at the start of a Turn and freezes them, so the synchronous
 * `StepSnapshotMaterialSource` can read them on every Step without doing I/O
 * and without ever observing a mid-Turn source change.
 *
 * Phase 1 covers only the user-layer rule file `<home>/.nexora/AGENTS.md`.
 * The project layer (`<workspace>/.nexora/AGENTS.md`) is deliberately not read:
 * it needs project trust (ADR-0016), which is a separate, later phase.
 */

export const USER_RULE_FRAGMENT_KEY = "rule:user:AGENTS.md";

/**
 * Standing instructions form the stable, cacheable prompt prefix, so they use a
 * priority band strictly below `COMPACTION_SUMMARY_FRAGMENT_PRIORITY` (1000).
 * The compaction summary follows the rules and the conversation follows both.
 */
export const USER_RULE_FRAGMENT_PRIORITY = 100;

export type UserRuleFileReader = (homeDirectory: string) => UserRuleReadResult;

export interface ContextAssemblerOptions {
  readonly homeDirectory?: string;
  /** Injectable reader; defaults to the real bounded file reader. */
  readonly readRuleFile?: UserRuleFileReader;
  readonly logger?: Logger;
}

export function assembleContextFragments(options: ContextAssemblerOptions = {}): readonly CapturedContextFragment[] {
  if (options.homeDirectory === undefined) {
    // No home means no user rules; callers that want rules pass it explicitly.
    return EMPTY;
  }
  const read = options.readRuleFile ?? readUserRuleFile;
  const result = read(options.homeDirectory);
  if (!result.ok) {
    if (result.reason !== "missing") {
      // Operational note only: key + reason, never content or path.
      options.logger?.warn("context.rule.skipped", { reason: result.reason });
    }
    return EMPTY;
  }
  // hashText hashes the NFC form, so normalize once and store what is hashed.
  const content = result.content.normalize("NFC");
  if (content.length === 0) {
    // An empty (or BOM-only) file is not injected.
    return EMPTY;
  }
  return deepFreeze([deepFreeze({
    key: USER_RULE_FRAGMENT_KEY,
    role: "system",
    priority: USER_RULE_FRAGMENT_PRIORITY,
    content,
    contentHash: hashText(content),
  } satisfies CapturedContextFragment)]);
}

const EMPTY: readonly CapturedContextFragment[] = deepFreeze([]);
