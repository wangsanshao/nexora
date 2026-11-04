import type { ThreadState } from "../domain/model.js";
import { buildToolCard } from "./cards.js";

export type TuiEntryKind = "user" | "agent" | "reasoning" | "tool_call" | "tool_output";

export interface TuiEntry {
  readonly id: string;
  readonly kind: TuiEntryKind;
  readonly title: string;
  readonly text: string;
  /** Extra card body lines (patch diff, command) rendered under the entry. */
  readonly details?: readonly string[];
  /** True while the text is an uncommitted stream delta. */
  readonly pending?: boolean;
}

export interface TranscriptOptions {
  readonly maxEntries?: number;
  readonly maxTextChars?: number;
}

const defaultMaxEntries = 50;
const defaultMaxTextChars = 2_000;

/**
 * Local surface projection of the authoritative Thread state.
 *
 * The TUI is a foreground user surface (ADR-0034 "Local Plain Exec" audience),
 * so it may display transcript text; machine protocols must not reuse this.
 * Entries are ordered by `appendedRecordSequence`, which is the only ordering
 * shared by model and agent items.
 */
export function buildTranscript(state: ThreadState | null, options: TranscriptOptions = {}): readonly TuiEntry[] {
  if (!state) return [];
  const maxEntries = options.maxEntries ?? defaultMaxEntries;
  const maxTextChars = options.maxTextChars ?? defaultMaxTextChars;

  const entries: Array<{ readonly sequence: number; readonly entry: TuiEntry }> = [];
  for (const item of state.modelItems) {
    if (item.type === "user_message") {
      entries.push({
        sequence: item.appendedRecordSequence,
        entry: {
          id: item.id, kind: "user", title: "user", text: truncate(item.text, maxTextChars),
          ...(item.images?.length ? { details: [`[${item.images.length} image${item.images.length === 1 ? "" : "s"} attached]`] } : {}),
        },
      });
    } else if (item.type === "tool_call") {
      const details = buildToolCard(item.name, item.argumentsJson);
      entries.push({
        sequence: item.appendedRecordSequence,
        entry: {
          id: item.id,
          kind: "tool_call",
          title: item.name,
          text: `#${item.callIndex} ${item.callId}`,
          ...(details.length === 0 ? {} : { details }),
        },
      });
    } else if (item.type === "tool_output") {
      entries.push({
        sequence: item.appendedRecordSequence,
        entry: { id: item.id, kind: "tool_output", title: item.status, text: item.callId },
      });
    }
  }
  for (const item of state.agentItems) {
    // The user's message already comes from the steered model item.
    if (item.type === "userMessage") continue;
    const kind: TuiEntryKind = item.type === "agentMessage" ? "agent" : "reasoning";
    entries.push({
      sequence: item.appendedRecordSequence,
      entry: { id: item.id, kind, title: kind, text: truncate(item.text, maxTextChars) },
    });
  }

  entries.sort((left, right) => left.sequence - right.sequence);
  const visible = entries.length > maxEntries ? entries.slice(entries.length - maxEntries) : entries;
  return visible.map(({ entry }) => entry);
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}
