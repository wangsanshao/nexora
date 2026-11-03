import type { ApprovalAuditSummary, ApprovalPurpose, ApprovalStatus } from "./approval.js";
import type { ArtifactHash, ArtifactId } from "./artifacts.js";
import type { CanonicalIntentHash } from "./canonical-intent.js";
import { assertPositiveSafeSequence } from "./envelopes.js";
import { recordRef } from "./model.js";
import type {
  ActivityRef,
  AgentItemId,
  ApprovalId,
  CompactionPhase,
  CompactionReason,
  CompactionStrategy,
  CorrelationId,
  DomainFailure,
  EventId,
  IsoTimestamp,
  ModelItemId,
  SamplingStepId,
  SamplingStepUsage,
  ThreadId,
  ToolCallId,
  TurnId,
  TurnInterruptionReason,
} from "./model.js";
import type { ThreadRecord } from "./records.js";

export type CoreEventPayload = DurableCoreEventPayload | EphemeralCoreEventPayload;

export type DurableCoreEventPayload =
  | { readonly durability: "durable"; readonly type: "thread.created"; readonly configRevision: string }
  | { readonly durability: "durable"; readonly type: "thread.archived" }
  | { readonly durability: "durable"; readonly type: "turn.queued"; readonly turnId: TurnId }
  | {
      readonly durability: "durable";
      readonly type: "turn.steerQueued";
      readonly turnId: TurnId;
      readonly itemId: ModelItemId;
      /** Steered input is always a user message; audiences need the kind. */
      readonly itemType: "user_message";
    }
  | {
      readonly durability: "durable";
      readonly type: "turn.phaseChanged";
      readonly turnId: TurnId;
      readonly from: "queued" | "preparing" | "sampling" | "executingTools" | "awaitingApproval" | "compacting";
      readonly to: "queued" | "preparing" | "sampling" | "executingTools" | "awaitingApproval" | "compacting";
    }
  | { readonly durability: "durable"; readonly type: "turn.completed"; readonly turnId: TurnId }
  | {
      readonly durability: "durable";
      readonly type: "turn.failed";
      readonly turnId: TurnId;
      readonly failure: DomainFailure;
    }
  | {
      readonly durability: "durable";
      readonly type: "turn.interrupted";
      readonly turnId: TurnId;
      readonly reason: TurnInterruptionReason;
    }
  | {
      readonly durability: "durable";
      readonly type: "turn.recoverable";
      readonly turnId: TurnId;
      readonly failure: DomainFailure;
      readonly interruptionReason: TurnInterruptionReason | null;
    }
  | {
      readonly durability: "durable";
      readonly type: "turn.recoveryQueued";
      readonly turnId: TurnId;
      readonly recoveredFromTurnId: TurnId;
    }
  | {
      readonly durability: "durable";
      readonly type: "samplingStep.started";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly ordinal: number;
      readonly consumedSteerItemIds: readonly ModelItemId[];
    }
  | {
      readonly durability: "durable";
      readonly type: "samplingStep.completed";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly usage: SamplingStepUsage | null;
      readonly requestId: string | null;
    }
  | {
      readonly durability: "durable";
      readonly type: "samplingStep.failed";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly failure: DomainFailure;
    }
  | {
      readonly durability: "durable";
      readonly type: "toolExecution.started";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly callId: ToolCallId;
      readonly callIndex: number;
      readonly name: string;
      readonly toolRevision: string;
      readonly argumentsHash: string;
    }
  | {
      readonly durability: "durable";
      readonly type: "modelItem.appended";
      readonly item:
        | {
            readonly itemType: "user_message";
            readonly itemId: ModelItemId;
            readonly turnId: TurnId;
          }
        | {
            readonly itemType: "assistant_message" | "reasoning_summary" | "provider_opaque_state";
            readonly itemId: ModelItemId;
            readonly turnId: TurnId;
            readonly stepId: SamplingStepId;
          }
        | {
            readonly itemType: "tool_call";
            readonly itemId: ModelItemId;
            readonly turnId: TurnId;
            readonly stepId: SamplingStepId;
            readonly callId: ToolCallId;
            readonly callIndex: number;
            readonly name: string;
            readonly argumentsHash: string;
          }
        | {
            readonly itemType: "tool_output";
            readonly itemId: ModelItemId;
            readonly turnId: TurnId;
            readonly stepId: SamplingStepId;
            readonly callId: ToolCallId;
            readonly callIndex: number;
            readonly status: "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool";
            readonly outputHash: string;
          };
    }
  | {
      readonly durability: "durable";
      readonly type: "agentItem.appended";
      readonly item: {
        readonly itemType: "userMessage" | "agentMessage" | "reasoningSummary";
        readonly itemId: AgentItemId;
        readonly turnId: TurnId;
        readonly sourceModelItemId: ModelItemId;
        readonly text: string;
      };
    }
  | {
      readonly durability: "durable";
      readonly type: "artifact.referenced";
      readonly artifactId: ArtifactId;
      readonly hash: ArtifactHash;
      readonly sizeBytes: number;
    }
  | {
      readonly durability: "durable";
      readonly type: "context.compacted";
      readonly checkpointId: string;
      readonly reason: CompactionReason;
      readonly phase: CompactionPhase;
      readonly strategy: CompactionStrategy;
      readonly sourceRecordSequence: number;
      readonly retainedItemCount: number;
      readonly droppedItemCount: number;
      readonly estimatedTokensBefore: number;
      readonly estimatedTokensAfter: number;
      readonly targetTokens: number;
    }
  | {
      readonly durability: "durable";
      readonly type: "approval.requested";
      readonly turnId: TurnId;
      readonly approvalId: ApprovalId;
      readonly intentHash: CanonicalIntentHash;
      readonly intentSchemaVersion: 1 | 2;
      readonly purpose?: ApprovalPurpose;
      readonly summary: ApprovalAuditSummary;
    }
  | {
      readonly durability: "durable";
      readonly type: "approval.resolved";
      readonly turnId: TurnId;
      readonly approvalId: ApprovalId;
      readonly intentHash: CanonicalIntentHash;
      readonly status: Exclude<ApprovalStatus, "requested">;
      readonly reason: string | null;
    };

export type EphemeralCoreEventPayload =
  | {
      readonly durability: "ephemeral";
      readonly type: "agentMessage.delta";
      readonly itemId: AgentItemId;
      readonly turnId: TurnId;
      readonly delta: string;
    }
  | {
      readonly durability: "ephemeral";
      readonly type: "reasoningSummary.delta";
      readonly itemId: AgentItemId;
      readonly turnId: TurnId;
      readonly delta: string;
    }
  | {
      readonly durability: "ephemeral";
      readonly type: "command.outputDelta";
      readonly itemId: AgentItemId;
      readonly turnId: TurnId;
      readonly stream: "stdout" | "stderr";
      readonly delta: string;
    };

/** A realtime projection. It is neither a journal record nor a replay input. */
export interface CoreEvent {
  readonly schemaVersion: 1;
  readonly eventId: EventId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | null;
  readonly itemId: ModelItemId | AgentItemId | null;
  readonly activitySequence: number;
  readonly occurredAt: IsoTimestamp;
  readonly causationId: ActivityRef;
  readonly correlationId: CorrelationId;
  readonly event: CoreEventPayload;
}

export interface CoreEventProjectionInput {
  readonly eventId: EventId;
  readonly activitySequence: number;
}

export function projectThreadRecordToCoreEvent(
  record: ThreadRecord,
  input: CoreEventProjectionInput,
): CoreEvent {
  assertPositiveSafeSequence(input.activitySequence, "activitySequence");
  const base = {
    schemaVersion: 1 as const,
    eventId: input.eventId,
    threadId: record.threadId,
    activitySequence: input.activitySequence,
    occurredAt: record.recordedAt,
    causationId: recordRef(record.recordId),
    correlationId: record.correlationId,
  };
  const payload = record.payload;

  switch (payload.type) {
    case "thread.created":
      return {
        ...base,
        turnId: null,
        itemId: null,
        event: { durability: "durable", type: payload.type, configRevision: payload.configRevision },
      };
    case "thread.archived":
      return { ...base, turnId: null, itemId: null, event: { durability: "durable", type: payload.type } };
    case "turn.queued":
    case "turn.completed":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: { durability: "durable", type: payload.type, turnId: payload.turnId },
      };
    case "turn.steerQueued":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: payload.item.itemId,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          itemId: payload.item.itemId,
          itemType: payload.item.itemType,
        },
      };
    case "turn.phaseChanged":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: { durability: "durable", type: payload.type, turnId: payload.turnId, from: payload.from, to: payload.to },
      };
    case "turn.failed":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: { durability: "durable", type: payload.type, turnId: payload.turnId, failure: { ...payload.failure } },
      };
    case "turn.recoverable":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          failure: { ...payload.failure },
          interruptionReason: payload.interruptionReason,
        },
      };
    case "turn.interrupted":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: { durability: "durable", type: payload.type, turnId: payload.turnId, reason: payload.reason },
      };
    case "turn.recoveryQueued":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          recoveredFromTurnId: payload.recoveredFromTurnId,
        },
      };
    case "samplingStep.started":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          stepId: payload.stepId,
          ordinal: payload.ordinal,
          consumedSteerItemIds: [...payload.consumedSteerItemIds],
        },
      };
    case "samplingStep.completed":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          stepId: payload.stepId,
          usage: payload.usage ?? null,
          requestId: payload.requestId ?? null,
        },
      };
    case "samplingStep.failed":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          stepId: payload.stepId,
          failure: { ...payload.failure },
        },
      };
    case "toolExecution.started":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          stepId: payload.stepId,
          callId: payload.callId,
          callIndex: payload.callIndex,
          name: payload.name,
          toolRevision: payload.toolRevision,
          argumentsHash: payload.argumentsHash,
        },
      };
    case "modelItem.appended": {
      const item = payload.item;
      if (item.itemType === "user_message") {
        return {
          ...base,
          turnId: item.turnId,
          itemId: item.itemId,
          event: {
            durability: "durable",
            type: payload.type,
            item: {
              itemType: item.itemType,
              itemId: item.itemId,
              turnId: item.turnId,
            },
          },
        };
      }
      const redactedItem =
        item.itemType === "tool_call"
          ? {
              itemType: item.itemType,
              itemId: item.itemId,
              turnId: item.turnId,
              stepId: item.stepId,
              callId: item.callId,
              callIndex: item.callIndex,
              name: item.name,
              argumentsHash: item.argumentsHash,
            }
          : item.itemType === "tool_output"
            ? {
                itemType: item.itemType,
                itemId: item.itemId,
                turnId: item.turnId,
                stepId: item.stepId,
                callId: item.callId,
                callIndex: item.callIndex,
                status: item.status,
                outputHash: item.outputHash,
              }
            : {
                itemType: item.itemType,
                itemId: item.itemId,
                turnId: item.turnId,
                stepId: item.stepId,
              };
      return {
        ...base,
        turnId: item.turnId,
        itemId: item.itemId,
        event: {
          durability: "durable",
          type: payload.type,
          item: redactedItem,
        },
      };
    }
    case "agentItem.appended":
      return {
        ...base,
        turnId: payload.item.turnId,
        itemId: payload.item.itemId,
        event: {
          durability: "durable",
          type: payload.type,
          item: {
            itemType: payload.item.itemType,
            itemId: payload.item.itemId,
            turnId: payload.item.turnId,
            sourceModelItemId: payload.item.sourceModelItemId,
            text: payload.item.text,
          },
        },
      };
    case "artifact.referenced":
      return {
        ...base,
        turnId: null,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          artifactId: payload.reference.artifactId,
          hash: payload.reference.hash,
          sizeBytes: payload.reference.sizeBytes,
        },
      };
    case "context.compacted":
      return {
        ...base,
        turnId: null,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          checkpointId: payload.checkpoint.checkpointId,
          reason: payload.checkpoint.reason,
          phase: payload.checkpoint.phase,
          strategy: payload.checkpoint.strategy,
          sourceRecordSequence: payload.checkpoint.sourceRecordSequence,
          retainedItemCount: payload.checkpoint.retainedItemIds.length,
          droppedItemCount: payload.checkpoint.droppedItemIds.length,
          estimatedTokensBefore: payload.checkpoint.tokenAccounting.estimatedTokensBefore,
          estimatedTokensAfter: payload.checkpoint.tokenAccounting.estimatedTokensAfter,
          targetTokens: payload.checkpoint.tokenAccounting.targetTokens,
        },
      };
    case "approval.requested":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          approvalId: payload.approvalId,
          intentHash: payload.intentHash,
          intentSchemaVersion: payload.intentSchemaVersion,
          ...(payload.purpose ? { purpose: payload.purpose } : {}),
          summary: structuredClone(payload.summary) as ApprovalAuditSummary,
        },
      };
    case "approval.resolved":
      return {
        ...base,
        turnId: payload.turnId,
        itemId: null,
        event: {
          durability: "durable",
          type: payload.type,
          turnId: payload.turnId,
          approvalId: payload.approvalId,
          intentHash: payload.intentHash,
          status: payload.status,
          reason: payload.reason,
        },
      };
  }
}
