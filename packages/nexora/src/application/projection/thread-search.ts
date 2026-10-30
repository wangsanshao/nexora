import type { ThreadState } from "../../domain/model.js";
import type { ThreadSearchMatch } from "../../ports/projection-store.js";

const snippetRadius = 60;
const defaultSearchLimit = 20;
const maxSearchLimit = 100;
const defaultMatchesPerThread = 5;
const maxMatchesPerThread = 20;
const maxQueryLength = 256;

export interface NormalizedSearchOptions {
  readonly query: string;
  readonly limit: number;
  readonly maxMatchesPerThread: number;
}

export function normalizeSearchOptions(options: {
  readonly query: string;
  readonly limit?: number;
  readonly maxMatchesPerThread?: number;
}): NormalizedSearchOptions {
  if (typeof options.query !== "string" || options.query.length === 0 || options.query.length > maxQueryLength || options.query.includes("\0")) {
    throw new RangeError(`Search query must be between 1 and ${maxQueryLength} characters`);
  }
  const limit = options.limit ?? defaultSearchLimit;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > maxSearchLimit) {
    throw new RangeError(`Search limit must be a positive safe integer no greater than ${maxSearchLimit}`);
  }
  const perThread = options.maxMatchesPerThread ?? defaultMatchesPerThread;
  if (!Number.isSafeInteger(perThread) || perThread <= 0 || perThread > maxMatchesPerThread) {
    throw new RangeError(`maxMatchesPerThread must be a positive safe integer no greater than ${maxMatchesPerThread}`);
  }
  return { query: options.query, limit, maxMatchesPerThread: perThread };
}

/**
 * Searches the content-safe parts of a Thread projection: user/assistant text,
 * reasoning summaries and tool names. Tool outputs and provider opaque state are
 * never searched, so a query cannot pull large or opaque payloads into results.
 */
export function searchThreadState(
  state: ThreadState,
  query: string,
  maxMatches: number,
): readonly ThreadSearchMatch[] {
  const needle = query.toLowerCase();
  const matches: ThreadSearchMatch[] = [];
  for (const item of state.modelItems) {
    if (matches.length >= maxMatches) {
      break;
    }
    const text = (() => {
      switch (item.type) {
        case "user_message":
        case "assistant_message":
        case "reasoning_summary":
          return item.text;
        case "tool_call":
          return item.name;
        case "tool_output":
        case "provider_opaque_state":
          return null;
      }
    })();
    if (text === null) {
      continue;
    }
    const index = text.toLowerCase().indexOf(needle);
    if (index < 0) {
      continue;
    }
    matches.push({
      itemId: item.id,
      itemType: item.type,
      turnId: item.turnId,
      snippet: buildSnippet(text, index, query.length),
    });
  }
  return matches;
}

function buildSnippet(text: string, index: number, queryLength: number): string {
  const safeIndex = Math.min(Math.max(index, 0), text.length);
  const start = Math.max(0, safeIndex - snippetRadius);
  const end = Math.min(text.length, safeIndex + queryLength + snippetRadius);
  const slice = text.slice(start, end).replaceAll(/[\u0000-\u001f\u007f]/g, " ");
  return `${start > 0 ? "…" : ""}${slice}${end < text.length ? "…" : ""}`;
}
