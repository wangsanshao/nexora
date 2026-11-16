import type { CompactionCheckpoint, ThreadState } from "../domain/model.js";
import { runningFrame, type TuiTone } from "./theme.js";
import type { TuiStatusItem } from "../application/config/schema.js";
import type { ContextWindowBudget } from "../application/agent/context-budget.js";

export interface TuiCompactionView {
  readonly reason: CompactionCheckpoint["reason"];
  readonly phase: CompactionCheckpoint["phase"];
  readonly strategy: CompactionCheckpoint["strategy"];
  readonly before: number;
  readonly after: number;
  readonly target: number;
}

export interface TuiExactUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly serviceTier: string | null;
}

/**
 * Context/usage summary for the status panel.
 *
 * Context pressure stays an estimate: only the last sampling-step snapshot and
 * the most recent compaction checkpoint know the window. Token spend is exact
 * when the provider reported it, and the two are never merged into one number.
 */
export interface TuiUsageView {
  readonly modelName: string;
  readonly estimatedTokens: number | null;
  readonly availableTokens: number | null;
  readonly compactAtRatio: number | null;
  readonly compaction: TuiCompactionView | null;
  readonly exact: TuiExactUsage | null;
}

const defaultCompactAtRatio = 0.8;
const maxSeparatorColumns = 200;
const minSeparatorColumns = 10;
const ellipsis = "…";

export function buildUsageView(
  state: ThreadState | null,
  budget: ContextWindowBudget | null,
  modelName: string,
): TuiUsageView {
  const checkpoint = state?.checkpoints.at(-1) ?? null;
  const latestStep = state?.samplingSteps.at(-1) ?? null;
  const stepEstimate = latestStep?.snapshot.context.estimatedTokens ?? null;
  const estimatedTokens = stepEstimate ?? checkpoint?.tokenAccounting.estimatedTokensAfter ?? null;
  const exact = latestStep?.usage ?? null;
  return {
    modelName,
    estimatedTokens,
    availableTokens: budget ? availableTokens(budget) : null,
    compactAtRatio: budget ? compactRatio(budget) : null,
    compaction: checkpoint
      ? {
          reason: checkpoint.reason,
          phase: checkpoint.phase,
          strategy: checkpoint.strategy,
          before: checkpoint.tokenAccounting.estimatedTokensBefore,
          after: checkpoint.tokenAccounting.estimatedTokensAfter,
          target: checkpoint.tokenAccounting.targetTokens,
        }
      : null,
    exact: exact
      ? {
          inputTokens: exact.inputTokens,
          outputTokens: exact.outputTokens,
          totalTokens: exact.totalTokens,
          cachedInputTokens: exact.cachedInputTokens,
          reasoningOutputTokens: exact.reasoningOutputTokens,
          serviceTier: exact.serviceTier,
        }
      : null,
  };
}

export function availableTokens(budget: ContextWindowBudget): number {
  return Math.max(0, budget.contextWindowTokens - (budget.reserveOutputTokens ?? 0));
}

/** Display ratio of the compaction threshold; an absolute token threshold is shown as its share of the window. */
function compactRatio(budget: ContextWindowBudget): number {
  if (budget.compactAtTokens === undefined) return budget.compactAtRatio ?? defaultCompactAtRatio;
  const available = availableTokens(budget);
  return available === 0 ? 1 : Math.min(1, budget.compactAtTokens / available);
}

/** `12_345` becomes `12.3k`; values below 1k stay exact. */
export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "?";
  const rounded = Math.round(tokens);
  if (rounded < 1_000) return String(rounded);
  if (rounded < 1_000_000) return `${trimZero((rounded / 1_000).toFixed(1))}k`;
  return `${trimZero((rounded / 1_000_000).toFixed(1))}M`;
}

export function formatContextLine(usage: TuiUsageView, columns: number): string {
  const estimate = usage.estimatedTokens;
  if (estimate === null && usage.availableTokens === null) {
    return truncateToColumns("context: unavailable (no sampling step yet)", columns);
  }
  const parts: string[] = [];
  if (usage.availableTokens === null) {
    parts.push(`context: ~${formatTokens(estimate ?? 0)} tokens (estimated)`);
  } else {
    const used = estimate ?? 0;
    const ratio = usage.availableTokens === 0 ? 0 : Math.min(1, used / usage.availableTokens);
    parts.push(`context: ~${formatTokens(used)} / ${formatTokens(usage.availableTokens)} (${Math.round(ratio * 100)}%)`);
    parts.push(`compact at ${Math.round((usage.compactAtRatio ?? defaultCompactAtRatio) * 100)}%`);
  }
  return truncateToColumns(parts.join(" · "), columns);
}

/**
 * Exact token spend for the last sampling step, or null when the provider
 * reported nothing. Kept separate from the context estimate so a surface never
 * presents estimated and measured numbers as the same thing.
 */
/** What the footer shows when the configuration names nothing. */
export const defaultStatusLine: readonly TuiStatusItem[] = Object.freeze(["run-state", "model"]);

export interface TuiStatusInput {
  readonly running: boolean;
  readonly frame: number;
  readonly model: { readonly provider: string; readonly id: string };
  readonly status: string;
  readonly durabilityTier: string;
  readonly projection: boolean;
  readonly threadId: string;
  readonly usage: TuiUsageView;
}

/**
 * Renders the configured footer items. An item whose value is not known yet is
 * dropped instead of shown as a placeholder: a footer full of "n/a" trains the
 * operator to ignore it.
 */
export function formatStatusItems(items: readonly TuiStatusItem[], input: TuiStatusInput): string[] {
  const rendered: string[] = [];
  for (const item of items) {
    const text = formatStatusItem(item, input);
    if (text !== null) rendered.push(text);
  }
  return rendered;
}

function formatStatusItem(item: TuiStatusItem, input: TuiStatusInput): string | null {
  const usage = input.usage;
  const exact = usage.exact;
  switch (item) {
    case "run-state":
      return input.running ? `${runningFrame(input.frame)} running` : "ready";
    case "model":
      return input.model.id;
    case "provider":
      return input.model.provider;
    case "context-used": {
      if (usage.estimatedTokens === null || usage.availableTokens === null || usage.availableTokens <= 0) return null;
      return `${Math.round(Math.min(usage.estimatedTokens / usage.availableTokens, 1) * 100)}%`;
    }
    case "context-window-size":
      return usage.availableTokens === null ? null : formatTokenCount(usage.availableTokens);
    case "used-tokens":
      return exact === null ? null : formatTokenCount(exact.totalTokens);
    case "input-tokens":
      return exact === null ? null : `in ${formatTokenCount(exact.inputTokens)}`;
    case "output-tokens":
      return exact === null ? null : `out ${formatTokenCount(exact.outputTokens)}`;
    case "status":
      return input.status;
    case "durability":
      return `durability:${input.durabilityTier}`;
    case "projection":
      return `projection:${input.projection ? "on" : "off"}`;
    case "thread-id":
      return input.threadId;
  }
}

/** Tone for the run-state item, so "running" reads differently from "failed". */
export function statusItemTone(item: TuiStatusItem, input: TuiStatusInput): TuiTone {
  if (item !== "run-state") return "plain";
  return input.running ? "accent" : "plain";
}

function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

/**
 * A compact context-pressure bar. Text is the fallback: the percentage is always
 * printed, so the bar is decoration rather than the only signal.
 */
export function formatUsageBar(usage: TuiUsageView, cells = 10): string | null {
  const used = usage.estimatedTokens;
  const total = usage.availableTokens;
  if (used === null || total === null || total <= 0) return null;
  const ratio = Math.min(Math.max(used / total, 0), 1);
  const filled = Math.round(ratio * cells);
  return `${"▰".repeat(filled)}${"▱".repeat(Math.max(cells - filled, 0))} ${Math.round(ratio * 100)}%`;
}

/** Tone for the bar: past the compaction threshold the surface is in danger. */
export function usageBarTone(usage: TuiUsageView): "accent" | "warning" | "danger" {
  const used = usage.estimatedTokens;
  const total = usage.availableTokens;
  if (used === null || total === null || total <= 0) return "accent";
  const ratio = used / total;
  const compactAt = usage.compactAtRatio ?? defaultCompactAtRatio;
  if (ratio >= compactAt) return "danger";
  if (ratio >= compactAt * 0.75) return "warning";
  return "accent";
}

export function formatUsageLine(usage: TuiUsageView, columns: number): string | null {
  const exact = usage.exact;
  if (!exact) return null;
  const input =
    exact.cachedInputTokens === null
      ? `${formatTokens(exact.inputTokens)} in`
      : `${formatTokens(exact.inputTokens)} in (${formatTokens(exact.cachedInputTokens)} cached)`;
  const output =
    exact.reasoningOutputTokens === null
      ? `${formatTokens(exact.outputTokens)} out`
      : `${formatTokens(exact.outputTokens)} out (${formatTokens(exact.reasoningOutputTokens)} reasoning)`;
  const parts = [`tokens: ${input}`, output, `${formatTokens(exact.totalTokens)} total`];
  if (exact.serviceTier !== null) parts.push(`tier ${exact.serviceTier}`);
  return truncateToColumns(parts.join(" · "), columns);
}

export function formatCompactionLine(usage: TuiUsageView, columns: number): string | null {
  const compaction = usage.compaction;
  if (!compaction) return null;
  return truncateToColumns(
    `compaction: ${compaction.strategy} ${compaction.phase} (${compaction.reason}) ${formatTokens(compaction.before)} → ${formatTokens(compaction.after)} · target ${formatTokens(compaction.target)}`,
    columns,
  );
}

export function separatorWidth(columns: number): number {
  if (!Number.isFinite(columns)) return minSeparatorColumns;
  return Math.min(maxSeparatorColumns, Math.max(minSeparatorColumns, Math.floor(columns) - 1));
}

/**
 * Single-line truncation by display width so wide CJK glyphs cannot push a
 * status row past the terminal edge and reflow the frame.
 */
export function truncateToColumns(text: string, columns: number): string {
  const limit = Math.max(0, Math.floor(columns));
  if (limit === 0) return "";
  const sanitized = sanitize(text);
  let width = 0;
  let out = "";
  for (const character of sanitized) {
    const next = width + displayWidth(character);
    if (next > limit) {
      if (limit <= 1) return ellipsis;
      return `${trimToWidth(out, limit - 1)}${ellipsis}`;
    }
    width = next;
    out += character;
  }
  return out;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const character of text) width += characterWidth(character);
  return width;
}

function trimToWidth(text: string, limit: number): string {
  let width = 0;
  let out = "";
  for (const character of text) {
    const next = width + characterWidth(character);
    if (next > limit) break;
    width = next;
    out += character;
  }
  return out;
}

/** Strips control characters that would corrupt an Ink frame. */
export function sanitize(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function characterWidth(character: string): number {
  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint === 0) return 0;
  if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (codePoint >= 0x0300 && codePoint <= 0x036f) return 0;
  return isWide(codePoint) ? 2 : 1;
}

function isWide(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3041 && codePoint <= 0x33ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

function trimZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}
