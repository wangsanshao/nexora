/**
 * Composer completion suggestions (Phase 1: local input-history prefix match).
 *
 * A suggestion is purely a presentation-layer hint until the user accepts it:
 * nothing here mutates composer state, and the returned ghost text never
 * contains a newline so rendering it after the cursor stays on one row.
 */
import { composerSelectionRange, type ComposerState } from "./composer.js";

export interface ComposerSuggestion {
  /** Full completed composer text accepted by Tab; may span multiple lines. */
  readonly text: string;
  /** Single-line suffix rendered after the cursor as ghost text. */
  readonly ghost: string;
}

/** Inputs beyond the composer state that providers may consult. */
export interface ComposerSuggestionContext {
  /** Input history ordered oldest to newest (as exposed by the session port). */
  readonly history: readonly string[];
}

/**
 * Extensible suggestion provider. Returning null defers to the next provider;
 * the first non-null result wins. Future providers (model follow-ups, starter
 * prompts) plug in here without touching composer state.
 */
export type ComposerSuggestionProvider = (
  composer: ComposerState,
  context: ComposerSuggestionContext,
) => ComposerSuggestion | null;

/** Keeps only the part of `suffix` that fits on the current line. */
function singleLineGhost(suffix: string): string {
  const lineBreak = suffix.search(/[\r\n]/u);
  return lineBreak === -1 ? suffix : suffix.slice(0, lineBreak);
}

/**
 * Prefix completion from local input history. Walks history newest-to-oldest
 * and returns the first entry that starts with the draft and is strictly
 * longer. Returns null for an empty draft, an active selection, a cursor away
 * from the end, or when no entry matches.
 */
export function historyComposerSuggestion(
  composer: ComposerState,
  history: readonly string[],
): ComposerSuggestion | null {
  const draft = composer.text;
  if (draft.length === 0) return null;
  if (composer.cursor !== draft.length) return null;
  if (composerSelectionRange(composer) !== null) return null;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index]!;
    if (entry.length <= draft.length) continue;
    if (!entry.startsWith(draft)) continue;
    return {
      text: entry,
      ghost: singleLineGhost(entry.slice(draft.length)),
    };
  }
  return null;
}

/** Default provider chain for Phase 1: local input history only. */
export const DEFAULT_COMPOSER_SUGGESTION_PROVIDERS: readonly ComposerSuggestionProvider[] = Object.freeze([
  (composer, context) => historyComposerSuggestion(composer, context.history),
]);

/** Asks each provider in order and returns the first suggestion, if any. */
export function composerSuggestion(
  composer: ComposerState,
  context: ComposerSuggestionContext,
  providers: readonly ComposerSuggestionProvider[] = DEFAULT_COMPOSER_SUGGESTION_PROVIDERS,
): ComposerSuggestion | null {
  for (const provider of providers) {
    const suggestion = provider(composer, context);
    if (suggestion !== null) return suggestion;
  }
  return null;
}
