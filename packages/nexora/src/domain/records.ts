import type { DurableEnvelope } from "./envelopes.js";
import type {
  ActiveTurnStatus,
  AgentItem,
  AgentItemId,
  DomainFailure,
  ModelItem,
  ModelItemId,
  SamplingStepId,
  ThreadId,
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
    }
  | {
      readonly itemType: "assistant_message" | "reasoning_summary";
      readonly itemId: ModelItemId;
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly text: string;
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
    }
  | {
      readonly type: "samplingStep.failed";
      readonly turnId: TurnId;
      readonly stepId: SamplingStepId;
      readonly failure: DomainFailure;
    }
  | { readonly type: "modelItem.appended"; readonly item: ModelItemRecordData }
  | { readonly type: "agentItem.appended"; readonly item: AgentItemRecordData };

export type ThreadRecord = DurableEnvelope<ThreadRecordPayload>;

export function toModelItemRecordData(item: ModelItem): ModelItemRecordData {
  if (item.type === "user_message") {
    return {
      itemType: item.type,
      itemId: item.id,
      threadId: item.threadId,
      turnId: item.turnId,
      text: item.text,
    };
  }
  return {
    itemType: item.type,
    itemId: item.id,
    threadId: item.threadId,
    turnId: item.turnId,
    stepId: item.stepId,
    text: item.text,
  };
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
