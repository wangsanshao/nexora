import { hashText } from "../../domain/canonical-hash.js";
import type { CompactionSummary, ModelItem, ModelItemId } from "../../domain/model.js";

export interface ContextSummaryRequest {
  readonly texts: readonly string[];
  readonly maxOutputBytes: number;
  readonly signal: AbortSignal;
}

export interface ContextSummaryResult {
  readonly text: string;
}

/** Injected summarizer. Failures fall back to head-drop; the Actor never retries. */
export interface ContextSummarizer {
  summarize(request: ContextSummaryRequest): Promise<ContextSummaryResult>;
}

export interface ContextSummaryLimits {
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
}

export const defaultContextSummaryLimits: ContextSummaryLimits = Object.freeze({
  maxInputBytes: 16 * 1024,
  maxOutputBytes: 4 * 1024,
});

const credentialPattern =
  /(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/-]{16,}|api[_-]?key\s*[:=]\s*\S{8,})/gi;

/**
 * Builds the summarizer input from the items a head-drop plan would discard.
 * Tool outputs and opaque state never enter the summary, and credential-like
 * substrings are redacted before the text leaves the process.
 */
export function buildSummaryTexts(items: readonly ModelItem[], maxInputBytes: number, previousSummary?: string): readonly string[] {
  const texts: string[] = [];
  let remaining = maxInputBytes;
  if (previousSummary && remaining > 0) {
    const prefix = truncateToBytes(previousSummary.replace(credentialPattern, "[REDACTED]"), remaining);
    texts.push(prefix);
    remaining -= Buffer.byteLength(prefix, "utf8");
  }
  for (const item of items) {
    if (remaining <= 0) {
      break;
    }
    const text = (() => {
      switch (item.type) {
        case "user_message":
          return item.images ? `${item.text}${item.text.length > 0 ? "\n" : ""}[${item.images.length} images omitted]` : item.text;
        case "assistant_message":
        case "reasoning_summary":
          return item.text;
        case "tool_call":
          return `tool ${item.name}`;
        case "tool_output":
        case "provider_opaque_state":
          return null;
      }
    })();
    if (text === null) {
      continue;
    }
    const redacted = text.replace(credentialPattern, "[REDACTED]");
    const bytes = Buffer.byteLength(redacted, "utf8");
    if (bytes <= remaining) {
      texts.push(redacted);
      remaining -= bytes;
      continue;
    }
    const slice = truncateToBytes(redacted, remaining);
    if (slice.length > 0) {
      texts.push(slice);
    }
    remaining = 0;
  }
  return texts;
}

/** Rejects empty or oversized summaries instead of truncating model output. */
export function sanitizeSummaryText(text: unknown, maxOutputBytes: number): string | null {
  if (typeof text !== "string") {
    return null;
  }
  const normalized = text.normalize("NFC").replaceAll(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (normalized.length === 0 || Buffer.byteLength(normalized, "utf8") > maxOutputBytes) {
    return null;
  }
  return normalized;
}

export function createCompactionSummary(
  text: string,
  estimatedTokens: number,
  sourceItemIds: readonly ModelItemId[],
): CompactionSummary {
  return Object.freeze({
    text,
    sha256: hashText(text),
    estimatedTokens,
    sourceItemIds: Object.freeze([...sourceItemIds]) as readonly ModelItemId[],
  });
}

function truncateToBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let result = "";
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    result += character;
  }
  return result;
}
