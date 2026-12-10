import type { ModelItem, ThreadState } from "../domain/model.js";
import { buildToolCard, summarizeToolArguments } from "./cards.js";
import { previewToolOutput } from "./tool-output.js";

export type TuiEntryKind = "user" | "agent" | "reasoning" | "tool_call";

export type ToolOutputStatus = "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool";

export interface TuiEntry {
  readonly id: string;
  readonly kind: TuiEntryKind;
  readonly title: string;
  readonly text: string;
  /** Extra card body lines (patch diff) rendered under the entry. */
  readonly details?: readonly string[];
  /** True while the text is an uncommitted stream delta. */
  readonly pending?: boolean;
  /** Paired `tool_output` status; absent while the call has no output yet. */
  readonly status?: ToolOutputStatus;
  /** True when the tool is command-like, so the verb reads Ran/Running. */
  readonly command?: boolean;
  /** One-line argument summary rendered dim after the tool name. */
  readonly summary?: string;
  /** Bounded output preview lines rendered indented under the summary line. */
  readonly outputLines?: readonly string[];
  /**
   * True when this tool entry is expanded (its output preview and diff details
   * are shown). Absent means folded. Only the session's in-memory fold state
   * sets this; `buildTranscript` itself always leaves tool entries folded.
   */
  readonly expanded?: boolean;
}

export interface TranscriptOptions {
  readonly maxEntries?: number;
  readonly maxTextChars?: number;
}

const defaultMaxEntries = 50;
const defaultMaxTextChars = 2_000;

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
  const maxEntries = options.maxEntries ?? defaultMaxEntries;
  const maxTextChars = options.maxTextChars ?? defaultMaxTextChars;

  const outputs = new Map<string, ToolOutputItem>();
  for (const item of state.modelItems) {
    if (item.type === "tool_output") outputs.set(item.callId, item);
  }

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
      entries.push({
        sequence: item.appendedRecordSequence,
        entry: toolEntry(item, outputs.get(item.callId)),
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

function toolEntry(call: ToolCallItem, output: ToolOutputItem | undefined): TuiEntry {
  const { summary, command } = summarizeToolArguments(call.name, call.argumentsJson);
  const details = buildToolCard(call.name, call.argumentsJson);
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
