import { hashCanonicalJson, hashText } from "./canonical-hash.js";
import type {
  CompactionCheckpoint,
  CompactionPhase,
  CompactionReason,
  CompactionStrategy,
  CompactionSummary,
  CompactionTokenAccounting,
  ModelItemId,
  ThreadId,
} from "./model.js";

export interface CreateCompactionCheckpointInput {
  readonly threadId: ThreadId;
  readonly previousCheckpointId: string | null;
  readonly reason: CompactionReason;
  readonly phase: CompactionPhase;
  readonly sourceRecordSequence: number;
  readonly retainedItemIds: readonly ModelItemId[];
  readonly droppedItemIds: readonly ModelItemId[];
  readonly strategy: CompactionStrategy;
  readonly summary?: CompactionSummary | null;
  readonly tokenAccounting: CompactionTokenAccounting;
}

const reasons: readonly CompactionReason[] = ["context_limit", "manual", "model_switch"];
const phases: readonly CompactionPhase[] = ["pre_turn", "mid_turn"];
const strategies: readonly CompactionStrategy[] = ["drop_oldest", "summarized"];

/** Deterministic checkpoint identity: the retained window and source sequence. */
export function computeCompactionCheckpointId(input: {
  readonly threadId: ThreadId;
  readonly sourceRecordSequence: number;
  readonly strategy: CompactionStrategy;
  readonly retainedItemIds: readonly ModelItemId[];
  readonly summarySha256?: string | null;
}): `sha256:${string}` {
  return hashCanonicalJson({
    threadId: input.threadId,
    sourceRecordSequence: input.sourceRecordSequence,
    strategy: input.strategy,
    retainedItemIds: [...input.retainedItemIds],
    ...(input.summarySha256 ? { summarySha256: input.summarySha256 } : {}),
  });
}

/** Canonical hash of the retained/dropped partition and its token accounting. */
export function computeCompactionBaselineHash(input: {
  readonly sourceRecordSequence: number;
  readonly retainedItemIds: readonly ModelItemId[];
  readonly droppedItemIds: readonly ModelItemId[];
  readonly summarySha256?: string | null;
  readonly tokenAccounting: CompactionTokenAccounting;
}): `sha256:${string}` {
  return hashCanonicalJson({
    sourceRecordSequence: input.sourceRecordSequence,
    retainedItemIds: [...input.retainedItemIds],
    droppedItemIds: [...input.droppedItemIds],
    ...(input.summarySha256 ? { summarySha256: input.summarySha256 } : {}),
    tokenAccounting: {
      estimatedTokensBefore: input.tokenAccounting.estimatedTokensBefore,
      estimatedTokensAfter: input.tokenAccounting.estimatedTokensAfter,
      targetTokens: input.tokenAccounting.targetTokens,
    },
  });
}

export function createCompactionCheckpoint(input: CreateCompactionCheckpointInput): CompactionCheckpoint {
  const problem = describeCompactionCheckpointProblem({
    previousCheckpointId: input.previousCheckpointId,
    reason: input.reason,
    phase: input.phase,
    sourceRecordSequence: input.sourceRecordSequence,
    retainedItemIds: input.retainedItemIds,
    droppedItemIds: input.droppedItemIds,
    strategy: input.strategy,
    summary: input.summary ?? null,
    tokenAccounting: input.tokenAccounting,
  });
  if (problem) {
    throw new RangeError(problem);
  }
  const retainedItemIds = Object.freeze([...input.retainedItemIds]) as readonly ModelItemId[];
  const droppedItemIds = Object.freeze([...input.droppedItemIds]) as readonly ModelItemId[];
  const summary = input.summary ?? null;
  return Object.freeze({
    checkpointId: computeCompactionCheckpointId({
      threadId: input.threadId,
      sourceRecordSequence: input.sourceRecordSequence,
      strategy: input.strategy,
      retainedItemIds,
      summarySha256: summary?.sha256 ?? null,
    }),
    previousCheckpointId: input.previousCheckpointId,
    reason: input.reason,
    phase: input.phase,
    sourceRecordSequence: input.sourceRecordSequence,
    retainedItemIds,
    droppedItemIds,
    baselineHash: computeCompactionBaselineHash({
      sourceRecordSequence: input.sourceRecordSequence,
      retainedItemIds,
      droppedItemIds,
      summarySha256: summary?.sha256 ?? null,
      tokenAccounting: input.tokenAccounting,
    }),
    strategy: input.strategy,
    summary,
    tokenAccounting: Object.freeze({ ...input.tokenAccounting }),
  });
}

/** Shape-only validation shared by the reducer and replay invariants. */
export function describeCompactionCheckpointProblem(checkpoint: {
  readonly previousCheckpointId: string | null;
  readonly reason: CompactionReason;
  readonly phase: CompactionPhase;
  readonly sourceRecordSequence: number;
  readonly retainedItemIds: readonly ModelItemId[];
  readonly droppedItemIds: readonly ModelItemId[];
  readonly strategy: CompactionStrategy;
  readonly summary: CompactionSummary | null;
  readonly tokenAccounting: CompactionTokenAccounting;
}): string | null {
  if (!reasons.includes(checkpoint.reason)) {
    return "Compaction checkpoint reason is invalid";
  }
  if (!phases.includes(checkpoint.phase)) {
    return "Compaction checkpoint phase is invalid";
  }
  if (!strategies.includes(checkpoint.strategy)) {
    return "Compaction checkpoint strategy is invalid";
  }
  if (!Number.isSafeInteger(checkpoint.sourceRecordSequence) || checkpoint.sourceRecordSequence <= 0) {
    return "Compaction checkpoint sourceRecordSequence must be a positive safe integer";
  }
  if (checkpoint.previousCheckpointId !== null && !isHash(checkpoint.previousCheckpointId)) {
    return "Compaction checkpoint previousCheckpointId is invalid";
  }
  if (checkpoint.retainedItemIds.length === 0) {
    return "Compaction checkpoint must retain at least one item";
  }
  const seen = new Set<string>();
  for (const id of [...checkpoint.retainedItemIds, ...checkpoint.droppedItemIds]) {
    if (typeof id !== "string" || id.length === 0) {
      return "Compaction checkpoint item ID is invalid";
    }
    if (seen.has(id)) {
      return `Compaction checkpoint repeats item ${id}`;
    }
    seen.add(id);
  }
  if (checkpoint.strategy === "drop_oldest" && checkpoint.summary !== null) {
    return "drop_oldest checkpoint must not carry a summary";
  }
  if (checkpoint.strategy === "summarized") {
    const summary = checkpoint.summary;
    if (summary === null) {
      return "summarized checkpoint requires a summary";
    }
    if (typeof summary.text !== "string" || summary.text.length === 0) {
      return "Compaction summary text must not be empty";
    }
    if (!isHash(summary.sha256) || hashText(summary.text) !== summary.sha256) {
      return "Compaction summary hash does not match its text";
    }
    if (!Number.isSafeInteger(summary.estimatedTokens) || summary.estimatedTokens < 0) {
      return "Compaction summary estimatedTokens must be a non-negative safe integer";
    }
    if (summary.sourceItemIds.length === 0) {
      return "Compaction summary must reference at least one item";
    }
  }
  const { estimatedTokensBefore, estimatedTokensAfter, targetTokens } = checkpoint.tokenAccounting;
  for (const [label, value] of [
    ["estimatedTokensBefore", estimatedTokensBefore],
    ["estimatedTokensAfter", estimatedTokensAfter],
    ["targetTokens", targetTokens],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      return `Compaction checkpoint ${label} must be a non-negative safe integer`;
    }
  }
  if (estimatedTokensAfter > estimatedTokensBefore) {
    return "Compaction checkpoint must not increase estimated tokens";
  }
  if (targetTokens > estimatedTokensBefore) {
    return "Compaction checkpoint target exceeds the pre-compaction estimate";
  }
  return null;
}

export function compactionSummaryFragmentKey(checkpointId: string): string {
  return `compaction_summary:${checkpointId}`;
}

/**
 * Fragments render in ascending priority (ADR-0050). Standing instructions
 * (rules, project instructions, skill metadata) use priorities below this band
 * so they form the stable, cacheable prefix; the compaction summary follows
 * them and the conversation follows everything. Snapshots written before this
 * band existed carry summary priority 0; they are replayed as stored and never
 * re-sorted, and the next Step rebuilds its summary fragment with this value.
 */
export const COMPACTION_SUMMARY_FRAGMENT_PRIORITY = 1_000;

export function isCompactionCheckpointId(value: string): boolean {
  return isHash(value);
}

function isHash(value: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(value);
}
