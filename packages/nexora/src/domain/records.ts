import type { ApprovalAuditSummary, ApprovalPurpose, ApprovalStatus } from "./approval.js";
import type { ArtifactReference } from "./artifacts.js";
import type { CanonicalIntentHash, CanonicalIntentV2 } from "./canonical-intent.js";
import type { DurableEnvelope } from "./envelopes.js";
import type { JsonValue } from "./json-value.js";
import { parseUserImages, type UserImage } from "./image-input.js";
import type {
  ActiveTurnStatus,
  AgentItem,
  CompactionCheckpoint,
  AgentItemId,
  ApprovalId,
  DomainFailure,
  ModelItem,
  ModelItemId,
  SamplingStepId,
  SamplingStepUsage,
  ThreadId,
  ToolCallId,
  TurnId,
  TurnInterruptionReason,
} from "./model.js";
import type { StepSnapshot } from "./step-snapshot.js";

export type ModelItemRecordData =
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

export type AgentItemRecordData = {
  readonly itemType: "userMessage" | "agentMessage" | "reasoningSummary";
  readonly itemId: AgentItemId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly sourceModelItemId: ModelItemId;
  readonly text: string;
};

export type ThreadRecordPayload =
  | { readonly type: "thread.created"; readonly configRevision: string }
  | { readonly type: "thread.archived" }
  | { readonly type: "turn.queued"; readonly turnId: TurnId }
  | {
      readonly type: "turn.steerQueued";
      readonly turnId: TurnId;
      readonly item: Extract<ModelItemRecordData, { itemType: "user_message" }>;
    }
  | {
      readonly type: "turn.phaseChanged";
      readonly turnId: TurnId;
      readonly from: ActiveTurnStatus;
      readonly to: ActiveTurnStatus;
    }
  | { readonly type: "turn.completed"; readonly turnId: TurnId }
  | {
      readonly type: "turn.failed";
      readonly turnId: TurnId;
      readonly failure: DomainFailure;
    }
  | {
      readonly type: "turn.interrupted";
      readonly turnId: TurnId;
      readonly reason: TurnInterruptionReason;
    }
  | {
      readonly type: "turn.recoverable";
      readonly turnId: TurnId;
      readonly failure: DomainFailure;
      readonly interruptionReason: TurnInterruptionReason | null;
    }
  | {
      readonly type: "turn.recoveryQueued";
      readonly turnId: TurnId;
      readonly recoveredFromTurnId: TurnId;
    }
  | {
      readonly type: "samplingStep.started";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly ordinal: number;
      readonly consumedSteerItemIds: readonly ModelItemId[];
      readonly snapshot: StepSnapshot;
    }
  | {
      readonly type: "samplingStep.completed";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      /** Absent in records written before exact usage was captured. */
      readonly usage?: SamplingStepUsage | null;
      readonly requestId?: string | null;
    }
  | {
      readonly type: "samplingStep.failed";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly failure: DomainFailure;
    }
  | {
      readonly type: "toolExecution.started";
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
  | { readonly type: "modelItem.appended"; readonly item: ModelItemRecordData }
  | { readonly type: "agentItem.appended"; readonly item: AgentItemRecordData }
  | { readonly type: "artifact.referenced"; readonly reference: ArtifactReference }
  | { readonly type: "context.compacted"; readonly checkpoint: CompactionCheckpoint }
  | {
      readonly type: "approval.requested";
      readonly turnId: TurnId;
      readonly approvalId: ApprovalId;
      readonly intentHash: CanonicalIntentHash;
      readonly intentSchemaVersion: 1 | 2;
      readonly purpose?: ApprovalPurpose;
      readonly summary: ApprovalAuditSummary;
    }
  | {
      readonly type: "approval.resolved";
      readonly turnId: TurnId;
      readonly approvalId: ApprovalId;
      readonly intentHash: CanonicalIntentHash;
      readonly status: Exclude<ApprovalStatus, "requested">;
      readonly reason: string | null;
    };

export type ThreadRecord = DurableEnvelope<ThreadRecordPayload>;

export function toModelItemRecordData(item: ModelItem): ModelItemRecordData {
  switch (item.type) {
    case "user_message": {
      const images = parseUserImages(item.images, item.threadId);
      return {
        itemType: item.type,
        itemId: item.id,
        threadId: item.threadId,
        turnId: item.turnId,
        text: item.text,
        ...(images.length > 0 ? { images } : {}),
      };
    }
    case "assistant_message":
    case "reasoning_summary":
      return {
        itemType: item.type,
        itemId: item.id,
        threadId: item.threadId,
        turnId: item.turnId,
        stepId: item.stepId,
        text: item.text,
      };
    case "tool_call":
      return {
        itemType: item.type,
        itemId: item.id,
        threadId: item.threadId,
        turnId: item.turnId,
        stepId: item.stepId,
        callId: item.callId,
        callIndex: item.callIndex,
        name: item.name,
        argumentsJson: item.argumentsJson,
        argumentsHash: item.argumentsHash,
        providerItemId: item.providerItemId,
        providerCallId: item.providerCallId,
        providerOutputIndex: item.providerOutputIndex,
      };
    case "tool_output":
      return {
        itemType: item.type,
        itemId: item.id,
        threadId: item.threadId,
        turnId: item.turnId,
        stepId: item.stepId,
        callId: item.callId,
        callIndex: item.callIndex,
        status: item.status,
        output: item.output,
        outputHash: item.outputHash,
      };
    case "provider_opaque_state":
      return {
        itemType: item.type,
        itemId: item.id,
        threadId: item.threadId,
        turnId: item.turnId,
        stepId: item.stepId,
        providerItemId: item.providerItemId,
        provider: item.provider,
        compatibilityKey: item.compatibilityKey,
        payloadVersion: item.payloadVersion,
        payload: item.payload,
      };
  }
}

export function toAgentItemRecordData(item: AgentItem): AgentItemRecordData {
  return {
    itemType: item.type,
    itemId: item.id,
    threadId: item.threadId,
    turnId: item.turnId,
    sourceModelItemId: item.sourceModelItemId,
    text: item.text,
  };
}
