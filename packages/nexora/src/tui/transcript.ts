import type { ModelItem, ThreadState } from "../domain/model.js";
import { buildToolCard, buildToolInputLines, summarizeToolArguments } from "./cards.js";
import { previewToolOutput } from "./tool-output.js";

export type TuiEntryKind = "user" | "agent" | "reasoning" | "tool_call";

export type ToolOutputStatus = "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool";

export interface TuiEntry {
  readonly id: string;
  readonly kind: TuiEntryKind;
  readonly title: string;
  readonly text: string;
  /** Extra card body lines (full patch diff and any clipped input details). */
  readonly details?: readonly string[];
  /** True while the text is an uncommitted stream delta. */
  readonly pending?: boolean;
  /** Paired `tool_output` status; absent while the call has no output yet. */
  readonly status?: ToolOutputStatus;
  /** True when the tool is command-like, so the verb reads Ran/Running. */
  readonly command?: boolean;
  /** One-line argument summary rendered dim after the tool name. */
  readonly summary?: string;
  /** Complete tool output lines rendered indented under the summary line. */
  readonly outputLines?: readonly string[];
  /**
   * True when this tool entry is expanded (its full output and diff details
   * are shown). Absent means folded. Only the session's in-memory fold state
   * sets this; `buildTranscript` itself always leaves tool entries folded.
   */
  readonly expanded?: boolean;
}

export interface TranscriptOptions {
  /** Optional cap on returned entries; absent keeps every committed entry. */
  readonly maxEntries?: number;
  /** Optional explicit character cap; absent keeps message text complete. */
  readonly maxTextChars?: number;
}

type ToolCallItem = Extract<ModelItem, { readonly type: "tool_call" }>;
type ToolOutputItem = Extract<ModelItem, { readonly type: "tool_output" }>;

/** Status glyph for a tool call; carries meaning without colour. */
export function toolStatusSymbol(status: ToolOutputStatus | undefined): string {
  switch (status) {
    case "ok": return "✓";
    case "error": return "✗";
    case "cancelled":
    case "denied":
    case "uncertain": return "⊘";
    case "unknown_tool": return "?";
    default: return "◌";
  }
}

/** Verb for a tool call; command-like tools read Ran/Running. */
export function toolVerb(status: ToolOutputStatus | undefined, command: boolean): string {
  if (command) return status === undefined ? "Running" : "Ran";
  return status === undefined ? "Calling" : "Called";
}

/**
 * Local surface projection of the authoritative Thread state.
 *
 * The TUI is a foreground user surface (ADR-0034 "Local Plain Exec" audience),
 * so it may display transcript text; machine protocols must not reuse this.
 * Entries are ordered by `appendedRecordSequence`, which is the only ordering
 * shared by model and agent items. A tool call and its matching tool output
 * collapse into a single entry carrying status, argument summary and output
 * preview, so the transcript reads as one row per tool rather than two.
 */
export function buildTranscript(state: ThreadState | null, options: TranscriptOptions = {}): readonly TuiEntry[] {
  if (!state) return [];
  const maxEntries = options.maxEntries;
  const maxTextChars = options.maxTextChars;
  const renderText = (text: string): string => (maxTextChars === undefined ? text : truncate(text, maxTextChars));

  const outputs = new Map<string, ToolOutputItem>();
  for (const item of state.modelItems) {
    if (item.type === "tool_output") outputs.set(item.callId, item);
  }

  const committedAgentSources = new Set(
    state.agentItems.map((item) => item.sourceModelItemId as string),
  );
  const userModelItemIds = new Set<string>();
  const entries: Array<{ readonly sequence: number; readonly entry: TuiEntry }> = [];
  for (const item of state.modelItems) {
    if (item.type === "user_message") {
      userModelItemIds.add(item.id);
      entries.push({
        sequence: item.appendedRecordSequence,
        entry: {
          id: item.id, kind: "user", title: "user", text: renderText(item.text),
          ...(item.images?.length ? { details: [`[${item.images.length} image${item.images.length === 1 ? "" : "s"} attached]`] } : {}),
        },
      });
    } else if (item.type === "assistant_message" || item.type === "reasoning_summary") {
      // Agent items project these model items; only surface the model item when
      // no agent projection exists, so no committed message disappears and no
      // message is duplicated.
      if (committedAgentSources.has(item.id)) continue;
      const kind: TuiEntryKind = item.type === "assistant_message" ? "agent" : "reasoning";
      entries.push({
        sequence: item.appendedRecordSequence,
        entry: { id: item.id, kind, title: kind, text: renderText(item.text) },
      });
    } else if (item.type === "tool_call") {
      entries.push({
        sequence: item.appendedRecordSequence,
        entry: toolEntry(item, outputs.get(item.callId)),
      });
    }
  }
  for (const item of state.agentItems) {
    // The user's message already comes from the steered model item; keep the
    // agent copy only when no corresponding model item exists.
    if (item.type === "userMessage") {
      if (userModelItemIds.has(item.sourceModelItemId)) continue;
      entries.push({
        sequence: item.appendedRecordSequence,
        entry: { id: item.id, kind: "user", title: "user", text: renderText(item.text) },
      });
      continue;
    }
    const kind: TuiEntryKind = item.type === "agentMessage" ? "agent" : "reasoning";
    entries.push({
      sequence: item.appendedRecordSequence,
      entry: { id: item.id, kind, title: kind, text: renderText(item.text) },
    });
  }

  entries.sort((left, right) => left.sequence - right.sequence);
  const visible = maxEntries !== undefined && entries.length > maxEntries
    ? entries.slice(entries.length - maxEntries)
    : entries;
  return visible.map(({ entry }) => entry);
}

function toolEntry(call: ToolCallItem, output: ToolOutputItem | undefined): TuiEntry {
  const { summary, command } = summarizeToolArguments(call.name, call.argumentsJson);
  const details = [
    ...buildToolCard(call.name, call.argumentsJson),
    ...buildToolInputLines(call.name, call.argumentsJson),
  ];
  const outputLines = output === undefined ? undefined : previewToolOutput(output.output, call.name, command);
  return {
    id: call.id,
    kind: "tool_call",
    title: call.name,
    text: "",
    ...(details.length === 0 ? {} : { details }),
    ...(summary.length === 0 ? {} : { summary }),
    ...(command ? { command: true } : {}),
    ...(output === undefined ? {} : { status: output.status }),
    ...(outputLines === undefined || outputLines.length === 0 ? {} : { outputLines }),
  };
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  // Keep the newest characters (the conclusion of a reply) and mark the older
  // content with a leading ellipsis. Keeping the head instead would drop the
  // tail, so a long reply would end in a bare "…" exactly where the newest
  // content should be — the "bottom cut off" symptom.
  return `…${text.slice(text.length - maxChars)}`;
}
