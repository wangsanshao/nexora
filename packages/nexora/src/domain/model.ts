import type { ApprovalAuditSummary, ApprovalPurpose, ApprovalStatus } from "./approval.js";
import type { ArtifactReference } from "./artifacts.js";
import type { CanonicalIntentHash, CanonicalIntentV2 } from "./canonical-intent.js";
import type { JsonValue } from "./json-value.js";
import type { ValidatedStepSnapshot } from "./step-snapshot.js";

declare const idBrand: unique symbol;

export type BrandedId<Name extends string> = string & { readonly [idBrand]: Name };
export type ThreadId = BrandedId<"ThreadId">;
export type TurnId = BrandedId<"TurnId">;
export type SamplingStepId = BrandedId<"SamplingStepId">;
export type ModelItemId = BrandedId<"ModelItemId">;
export type AgentItemId = BrandedId<"AgentItemId">;
export type ToolCallId = BrandedId<"ToolCallId">;
export type CommandId = BrandedId<"CommandId">;
export type ApprovalId = BrandedId<"ApprovalId">;
export type EventId = BrandedId<"EventId">;
export type RecordId = BrandedId<"RecordId">;
export type CorrelationId = BrandedId<"CorrelationId">;
export type ActivityRef =
  | { readonly type: "command"; readonly id: CommandId }
  | { readonly type: "event"; readonly id: EventId }
  | { readonly type: "record"; readonly id: RecordId };
export type IsoTimestamp = string;

export interface DomainFailure {
  readonly code: string;
  readonly message: string;
}

export type ThreadLifecycle = "active" | "archived";
export type ActiveTurnStatus =
  | "queued"
  | "preparing"
  | "sampling"
  | "executingTools"
  | "awaitingApproval"
  | "compacting";
export type TurnStatus = ActiveTurnStatus | "completed" | "failed" | "interrupted" | "recoverable";
export type SamplingStepStatus = "active" | "completed" | "failed" | "interrupted";
export type TurnInterruptionReason = "user" | "shutdown";

export interface Thread {
  readonly id: ThreadId;
  readonly lifecycle: ThreadLifecycle;
  readonly activeTurnId: TurnId | null;
  readonly createdAt: IsoTimestamp;
  readonly archivedAt: IsoTimestamp | null;
  readonly configRevision: string;
  readonly lastRecordSequence: number;
}

export interface Turn {
  readonly id: TurnId;
  readonly threadId: ThreadId;
  readonly status: TurnStatus;
  readonly createdAt: IsoTimestamp;
  readonly updatedAt: IsoTimestamp;
  readonly recoveredFromTurnId: TurnId | null;
  readonly interruptionReason: TurnInterruptionReason | null;
  readonly terminalFailure: DomainFailure | null;
}

export interface SamplingStep {
  readonly id: SamplingStepId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly ordinal: number;
  readonly snapshot: ValidatedStepSnapshot;
  readonly consumedSteerItemIds: readonly ModelItemId[];
  readonly status: SamplingStepStatus;
  readonly startedAt: IsoTimestamp;
  readonly startedRecordSequence: number;
  readonly endedAt: IsoTimestamp | null;
  readonly terminalRecordSequence: number | null;
  readonly terminalFailure: DomainFailure | null;
}

export type ModelItem =
  | {
      readonly type: "user_message";
      readonly id: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly appendedRecordSequence: number;
      readonly text: string;
    }
  | {
      readonly type: "assistant_message";
      readonly id: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly appendedRecordSequence: number;
      readonly text: string;
    }
  | {
      readonly type: "reasoning_summary";
      readonly id: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly appendedRecordSequence: number;
      readonly text: string;
    }
  | {
      readonly type: "tool_call";
      readonly id: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly appendedRecordSequence: number;
      readonly callId: ToolCallId;
      readonly callIndex: number;
      readonly name: string;
      readonly argumentsJson: string;
      readonly argumentsHash: string;
      readonly providerItemId: string;
      readonly providerCallId: string;
      readonly providerOutputIndex: number;
    }
  | {
      readonly type: "tool_output";
      readonly id: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly appendedRecordSequence: number;
      readonly callId: ToolCallId;
      readonly callIndex: number;
      readonly status: "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool";
      readonly output: JsonValue;
      readonly outputHash: string;
    }
  | {
      readonly type: "provider_opaque_state";
      readonly id: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly appendedRecordSequence: number;
      readonly providerItemId: string;
      readonly provider: string;
      readonly compatibilityKey: string;
      readonly payloadVersion: number;
      readonly payload: JsonValue;
    };

export type AgentItem =
  | {
      readonly type: "userMessage";
      readonly id: AgentItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly sourceModelItemId: ModelItemId;
      readonly appendedRecordSequence: number;
      readonly text: string;
    }
  | {
      readonly type: "agentMessage";
      readonly id: AgentItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly sourceModelItemId: ModelItemId;
      readonly appendedRecordSequence: number;
      readonly text: string;
    }
  | {
      readonly type: "reasoningSummary";
      readonly id: AgentItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly sourceModelItemId: ModelItemId;
      readonly appendedRecordSequence: number;
      readonly text: string;
    };

export interface PendingSteer {
  readonly itemId: ModelItemId;
  readonly turnId: TurnId;
  readonly enqueuedRecordSequence: number;
}

export interface ToolExecution {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly stepId: SamplingStepId;
  readonly callId: ToolCallId;
  readonly callIndex: number;
  readonly name: string;
  readonly toolRevision: string;
  readonly argumentsHash: string;
  readonly executionSchemaVersion?: 1 | 2;
  readonly intent?: CanonicalIntentV2;
  readonly intentHash?: CanonicalIntentHash;
  readonly approvalId?: ApprovalId | null;
  readonly metadataLossApprovalId?: ApprovalId | null;
  readonly startedAt: IsoTimestamp;
  readonly startedRecordSequence: number;
}

export interface ApprovalProjection {
  readonly approvalId: ApprovalId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly intentHash: CanonicalIntentHash;
  readonly intentSchemaVersion: 1 | 2;
  readonly purpose?: ApprovalPurpose;
  readonly status: ApprovalStatus;
  readonly requestedAt: IsoTimestamp;
  readonly resolvedAt: IsoTimestamp | null;
  readonly summary: ApprovalAuditSummary;
  readonly resolutionReason: string | null;
}

export type CompactionReason = "context_limit" | "manual" | "model_switch";
export type CompactionPhase = "pre_turn" | "mid_turn";
export type CompactionStrategy = "drop_oldest" | "summarized";

export interface CompactionTokenAccounting {
  readonly estimatedTokensBefore: number;
  readonly estimatedTokensAfter: number;
  readonly targetTokens: number;
}

/** Bounded text summary of dropped items. Never regenerated during replay. */
export interface CompactionSummary {
  readonly text: string;
  readonly sha256: `sha256:${string}`;
  readonly estimatedTokens: number;
  readonly sourceItemIds: readonly ModelItemId[];
}

/** Durable context compaction decision. Item content stays in modelItem records. */
export interface CompactionCheckpoint {
  readonly checkpointId: string;
  readonly previousCheckpointId: string | null;
  readonly reason: CompactionReason;
  readonly phase: CompactionPhase;
  readonly sourceRecordSequence: number;
  readonly retainedItemIds: readonly ModelItemId[];
  readonly droppedItemIds: readonly ModelItemId[];
  readonly baselineHash: string;
  readonly strategy: CompactionStrategy;
  readonly summary: CompactionSummary | null;
  readonly tokenAccounting: CompactionTokenAccounting;
}

export interface ThreadState {
  readonly thread: Thread;
  readonly turns: readonly Turn[];
  readonly samplingSteps: readonly SamplingStep[];
  readonly modelItems: readonly ModelItem[];
  readonly agentItems: readonly AgentItem[];
  readonly pendingSteers: readonly PendingSteer[];
  readonly toolExecutions: readonly ToolExecution[];
  readonly artifactReferences: readonly ArtifactReference[];
  readonly approvals: readonly ApprovalProjection[];
  readonly checkpoints: readonly CompactionCheckpoint[];
}

export class DomainRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainRecordError";
  }
}

function asId<Name extends string>(value: string, name: Name): BrandedId<Name> {
  if (value.length === 0) {
    throw new TypeError(`${name} must not be empty`);
  }
  return value as BrandedId<Name>;
}

export const threadId = (value: string): ThreadId => asId(value, "ThreadId");
export const turnId = (value: string): TurnId => asId(value, "TurnId");
export const samplingStepId = (value: string): SamplingStepId => asId(value, "SamplingStepId");
export const modelItemId = (value: string): ModelItemId => asId(value, "ModelItemId");
export const agentItemId = (value: string): AgentItemId => asId(value, "AgentItemId");
export const toolCallId = (value: string): ToolCallId => asId(value, "ToolCallId");
export const commandId = (value: string): CommandId => asId(value, "CommandId");
export const approvalId = (value: string): ApprovalId => asId(value, "ApprovalId");
export const eventId = (value: string): EventId => asId(value, "EventId");
export const recordId = (value: string): RecordId => asId(value, "RecordId");
export const correlationId = (value: string): CorrelationId => asId(value, "CorrelationId");
export const commandRef = (id: CommandId): ActivityRef => ({ type: "command", id });
export const eventRef = (id: EventId): ActivityRef => ({ type: "event", id });
export const recordRef = (id: RecordId): ActivityRef => ({ type: "record", id });

export function isTerminalTurnStatus(
  status: TurnStatus,
): status is "completed" | "failed" | "interrupted" | "recoverable" {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "recoverable"
  );
}
