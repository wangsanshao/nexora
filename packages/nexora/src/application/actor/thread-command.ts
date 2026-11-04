import type { ApprovalAuditSummary, ApprovalPurpose, ApprovalStatus } from "../../domain/approval.js";
import type { ArtifactReference } from "../../domain/artifacts.js";
import type { CanonicalIntentHash, CanonicalIntentV2 } from "../../domain/canonical-intent.js";
import type { JsonValue } from "../../domain/json-value.js";
import { parseUserImages, type UserImage } from "../../domain/image-input.js";
import type {
  ActiveTurnStatus,
  ActivityRef,
  AgentItemId,
  ApprovalId,
  CommandId,
  CompactionCheckpoint,
  CorrelationId,
  DomainFailure,
  ModelItemId,
  SamplingStepId,
  SamplingStepUsage,
  ThreadId,
  ToolCallId,
  TurnId,
  TurnInterruptionReason,
} from "../../domain/model.js";
import type { ThreadRecordPayload } from "../../domain/records.js";
import {
  parseStoredStepSnapshot,
  type ValidatedStepSnapshot,
} from "../../domain/step-snapshot.js";

export type ModelItemCommandData =
  | {
      readonly itemType: "user_message";
      readonly itemId: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly text: string;
      readonly images?: readonly UserImage[];
    }
  | {
      readonly itemType: "assistant_message" | "reasoning_summary";
      readonly itemId: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly text: string;
    }
  | {
      readonly itemType: "tool_call";
      readonly itemId: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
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
      readonly itemType: "tool_output";
      readonly itemId: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly callId: ToolCallId;
      readonly callIndex: number;
      readonly status: "cancelled" | "denied" | "error" | "ok" | "uncertain" | "unknown_tool";
      readonly output: JsonValue;
      readonly outputHash: string;
    }
  | {
      readonly itemType: "provider_opaque_state";
      readonly itemId: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly providerItemId: string;
      readonly provider: string;
      readonly compatibilityKey: string;
      readonly payloadVersion: number;
      readonly payload: JsonValue;
    };

export interface AgentItemCommandData {
  readonly itemType: "userMessage" | "agentMessage" | "reasoningSummary";
  readonly itemId: AgentItemId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly sourceModelItemId: ModelItemId;
  readonly text: string;
}

export type ThreadCommand =
  | { readonly type: "thread.create"; readonly configRevision: string }
  | { readonly type: "thread.archive" }
  | { readonly type: "turn.queue"; readonly turnId: TurnId }
  | {
      readonly type: "turn.steer";
      readonly turnId: TurnId;
      readonly item: Extract<ModelItemCommandData, { itemType: "user_message" }>;
    }
  | {
      readonly type: "turn.changePhase";
      readonly turnId: TurnId;
      readonly from: ActiveTurnStatus;
      readonly to: ActiveTurnStatus;
    }
  | { readonly type: "turn.complete"; readonly turnId: TurnId }
  | { readonly type: "turn.fail"; readonly turnId: TurnId; readonly failure: DomainFailure }
  | { readonly type: "turn.interrupt"; readonly turnId: TurnId; readonly reason: TurnInterruptionReason }
  | {
      readonly type: "turn.markRecoverable";
      readonly turnId: TurnId;
      readonly failure: DomainFailure;
      readonly interruptionReason: TurnInterruptionReason | null;
    }
  | {
      readonly type: "turn.queueRecovery";
      readonly turnId: TurnId;
      readonly recoveredFromTurnId: TurnId;
    }
  | {
      readonly type: "samplingStep.start";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly ordinal: number;
      readonly consumedSteerItemIds: readonly ModelItemId[];
      readonly snapshot: ValidatedStepSnapshot;
    }
  | {
      readonly type: "samplingStep.complete";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly usage: SamplingStepUsage | null;
      readonly requestId: string | null;
    }
  | {
      readonly type: "samplingStep.fail";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly failure: DomainFailure;
    }
  | {
      readonly type: "toolExecution.start";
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
    }
  | {
      readonly type: "approval.request";
      readonly turnId: TurnId;
      readonly approvalId: ApprovalId;
      readonly intentHash: CanonicalIntentHash;
      readonly intentSchemaVersion?: 1 | 2;
      readonly purpose?: ApprovalPurpose;
      readonly summary: ApprovalAuditSummary;
    }
  | {
      readonly type: "approval.resolve";
      readonly turnId: TurnId;
      readonly approvalId: ApprovalId;
      readonly intentHash: CanonicalIntentHash;
      readonly status: Exclude<ApprovalStatus, "requested">;
      readonly reason?: string | null;
    }
  | { readonly type: "artifact.reference"; readonly reference: ArtifactReference }
  | { readonly type: "context.compact"; readonly checkpoint: CompactionCheckpoint }
  | { readonly type: "modelItem.append"; readonly item: ModelItemCommandData }
  | { readonly type: "agentItem.append"; readonly item: AgentItemCommandData };

export type SamplingStepLifecycleCommand = Extract<
  ThreadCommand,
  { readonly type: "samplingStep.start" | "samplingStep.complete" | "samplingStep.fail" }
>;

export function isSamplingStepLifecycleCommand(
  command: ThreadCommand,
): command is SamplingStepLifecycleCommand {
  return (
    command.type === "samplingStep.start" ||
    command.type === "samplingStep.complete" ||
    command.type === "samplingStep.fail"
  );
}

/** Commands only a Turn task or the Actor itself may create. */
export function isThreadActorInternalCommand(command: ThreadCommand): boolean {
  return isSamplingStepLifecycleCommand(command) || command.type === "context.compact";
}

export interface ThreadCommandSubmission {
  readonly commandId: CommandId;
  readonly causationId: ActivityRef | null;
  readonly correlationId: CorrelationId;
  readonly command: ThreadCommand;
}

export function threadCommandTurnId(command: ThreadCommand): TurnId | null {
  switch (command.type) {
    case "thread.create":
    case "thread.archive":
    case "artifact.reference":
    case "context.compact":
      return null;
    case "turn.queue":
    case "turn.steer":
    case "turn.changePhase":
    case "turn.complete":
    case "turn.fail":
    case "turn.interrupt":
    case "turn.markRecoverable":
    case "turn.queueRecovery":
    case "samplingStep.start":
    case "samplingStep.complete":
    case "samplingStep.fail":
    case "toolExecution.start":
    case "approval.request":
    case "approval.resolve":
      return command.turnId;
    case "modelItem.append":
    case "agentItem.append":
      return command.item.turnId;
  }
}

function cloneModelItemCommandData(item: ModelItemCommandData): ModelItemCommandData {
  if (item.itemType === "user_message") {
    const images = parseUserImages(item.images, item.threadId);
    return { itemType: item.itemType, itemId: item.itemId, threadId: item.threadId,
      turnId: item.turnId, text: item.text, ...(images.length > 0 ? { images } : {}) };
  }
  return structuredClone(item) as ModelItemCommandData;
}

export function threadCommandToRecordPayload(command: ThreadCommand): ThreadRecordPayload {
  switch (command.type) {
    case "thread.create":
      return { type: "thread.created", configRevision: command.configRevision };
    case "thread.archive":
      return { type: "thread.archived" };
    case "turn.queue":
      return { type: "turn.queued", turnId: command.turnId };
    case "turn.steer":
      return {
        type: "turn.steerQueued",
        turnId: command.turnId,
        item: cloneModelItemCommandData(command.item) as Extract<ModelItemCommandData, { itemType: "user_message" }>,
      };
    case "turn.changePhase":
      return {
        type: "turn.phaseChanged",
        turnId: command.turnId,
        from: command.from,
        to: command.to,
      };
    case "turn.complete":
      return { type: "turn.completed", turnId: command.turnId };
    case "turn.fail":
      return {
        type: "turn.failed",
        turnId: command.turnId,
        failure: { ...command.failure },
      };
    case "turn.interrupt":
      return { type: "turn.interrupted", turnId: command.turnId, reason: command.reason };
    case "turn.markRecoverable":
      return {
        type: "turn.recoverable",
        turnId: command.turnId,
        failure: { ...command.failure },
        interruptionReason: command.interruptionReason,
      };
    case "turn.queueRecovery":
      return {
        type: "turn.recoveryQueued",
        turnId: command.turnId,
        recoveredFromTurnId: command.recoveredFromTurnId,
      };
    case "samplingStep.start":
      return {
        type: "samplingStep.started",
        turnId: command.turnId,
        stepId: command.stepId,
        ordinal: command.ordinal,
        consumedSteerItemIds: [...command.consumedSteerItemIds],
        snapshot: parseStoredStepSnapshot(command.snapshot),
      };
    case "samplingStep.complete":
      return {
        type: "samplingStep.completed",
        turnId: command.turnId,
        stepId: command.stepId,
        usage: command.usage ? { ...command.usage } : null,
        requestId: command.requestId,
      };
    case "samplingStep.fail":
      return {
        type: "samplingStep.failed",
        turnId: command.turnId,
        stepId: command.stepId,
        failure: { ...command.failure },
      };
    case "toolExecution.start":
      return {
        type: "toolExecution.started",
        turnId: command.turnId,
        stepId: command.stepId,
        callId: command.callId,
        callIndex: command.callIndex,
        name: command.name,
        toolRevision: command.toolRevision,
        argumentsHash: command.argumentsHash,
        ...(command.executionSchemaVersion !== undefined ? { executionSchemaVersion: command.executionSchemaVersion } : {}),
        ...(command.intent ? { intent: structuredClone(command.intent) as CanonicalIntentV2 } : {}),
        ...(command.intentHash ? { intentHash: command.intentHash } : {}),
        ...(command.approvalId !== undefined ? { approvalId: command.approvalId } : {}),
        ...(command.metadataLossApprovalId !== undefined ? { metadataLossApprovalId: command.metadataLossApprovalId } : {}),
      };
    case "context.compact":
      return { type: "context.compacted", checkpoint: structuredClone(command.checkpoint) as CompactionCheckpoint };
    case "approval.request":
      return {
        type: "approval.requested",
        turnId: command.turnId,
        approvalId: command.approvalId,
        intentHash: command.intentHash,
        intentSchemaVersion: command.intentSchemaVersion ?? 1,
        ...(command.purpose ? { purpose: command.purpose } : {}),
        summary: structuredClone(command.summary) as ApprovalAuditSummary,
      };
    case "approval.resolve":
      return {
        type: "approval.resolved",
        turnId: command.turnId,
        approvalId: command.approvalId,
        intentHash: command.intentHash,
        status: command.status,
        reason: command.reason ?? null,
      };
    case "artifact.reference":
      return {
        type: "artifact.referenced",
        reference: structuredClone(command.reference) as ArtifactReference,
      };
    case "modelItem.append":
      return { type: "modelItem.appended", item: cloneModelItemCommandData(command.item) };
    case "agentItem.append":
      return {
        type: "agentItem.appended",
        item: {
          itemType: command.item.itemType,
          itemId: command.item.itemId,
          threadId: command.item.threadId,
          turnId: command.item.turnId,
          sourceModelItemId: command.item.sourceModelItemId,
          text: command.item.text,
        },
      };
  }
}
