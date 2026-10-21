import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import type { JsonValue } from "../../domain/json-value.js";
import {
  commandId,
  correlationId,
  modelItemId,
  type CommandId,
  type CorrelationId,
  type DomainFailure,
  type ModelItemId,
  type SamplingStepId,
  type ThreadId,
  type ThreadState,
  type ToolCallId,
  type TurnId,
} from "../../domain/model.js";
import type { ThreadCommand } from "./thread-command.js";

export const UNCERTAIN_TOOL_EXECUTION_FAILURE: DomainFailure = Object.freeze({
  code: "uncertain_tool_execution",
  message: "One or more tool execution outcomes are unknown; automatic retry is disabled.",
});

const uncertainToolOutput = Object.freeze({
  error: Object.freeze({
    code: "uncertain_tool_execution",
    message: "Tool execution outcome is unknown; automatic retry is disabled.",
  }),
}) satisfies JsonValue;

export interface UncertainToolOutputRecovery {
  readonly commandId: CommandId;
  readonly correlationId: CorrelationId;
  readonly command: ThreadCommand;
}

export interface UncertainTurnRecovery {
  readonly turnId: TurnId;
  readonly commandId: CommandId;
  readonly correlationId: CorrelationId;
  readonly command: ThreadCommand;
}

export interface UncertainToolRecoveryPlan {
  readonly outputs: readonly UncertainToolOutputRecovery[];
  readonly turns: readonly UncertainTurnRecovery[];
}

export function planUncertainToolRecovery(state: ThreadState): UncertainToolRecoveryPlan {
  const existingOutputsByCallId = new Set(
    state.modelItems
      .filter((item) => item.type === "tool_output")
      .map((item) => item.callId),
  );
  const recoveryOutputTurnIds = new Set(
    state.modelItems
      .filter(
        (item) =>
          item.type === "tool_output" &&
          item.status === "uncertain" &&
          item.id === uncertainOutputItemId(item.turnId, item.callId),
      )
      .map((item) => item.turnId),
  );

  const unresolvedExecutions = state.toolExecutions
    .filter((execution) => !existingOutputsByCallId.has(execution.callId))
    .toSorted(compareRecoverableExecution);

  const affectedTurnIds = new Set<TurnId>(recoveryOutputTurnIds);
  const outputs = unresolvedExecutions.map((execution): UncertainToolOutputRecovery => {
    affectedTurnIds.add(execution.turnId);
    const output = uncertainToolOutput;
    return {
      commandId: uncertainOutputCommandId(execution.turnId, execution.callId),
      correlationId: uncertainOutputCorrelationId(execution.turnId, execution.callId),
      command: {
        type: "modelItem.append",
        item: {
          itemType: "tool_output",
          itemId: uncertainOutputItemId(execution.turnId, execution.callId),
          threadId: execution.threadId,
          turnId: execution.turnId,
          stepId: execution.stepId,
          callId: execution.callId,
          callIndex: execution.callIndex,
          status: "uncertain",
          output,
          outputHash: hashCanonicalJson(output),
        },
      },
    };
  });

  const activeTurnIds = new Set(state.turns.filter((turn) => state.thread.activeTurnId === turn.id).map((turn) => turn.id));
  const turns = [...affectedTurnIds]
    .filter((turnId) => activeTurnIds.has(turnId))
    .sort()
    .map((turnId): UncertainTurnRecovery => ({
      turnId,
      commandId: uncertainTurnCommandId(turnId),
      correlationId: uncertainTurnCorrelationId(turnId),
      command: {
        type: "turn.markRecoverable",
        turnId,
        failure: UNCERTAIN_TOOL_EXECUTION_FAILURE,
        interruptionReason: null,
      },
    }));

  return { outputs, turns };
}

function compareRecoverableExecution(
  left: {
    readonly turnId: TurnId;
    readonly stepId: SamplingStepId;
    readonly callId: ToolCallId;
    readonly callIndex: number;
  },
  right: {
    readonly turnId: TurnId;
    readonly stepId: SamplingStepId;
    readonly callId: ToolCallId;
    readonly callIndex: number;
  },
): number {
  return (
    left.turnId.localeCompare(right.turnId) ||
    left.callIndex - right.callIndex ||
    left.stepId.localeCompare(right.stepId) ||
    left.callId.localeCompare(right.callId)
  );
}

function uncertainOutputItemId(turnId: TurnId, callId: ToolCallId): ModelItemId {
  return modelItemId(namespacedRecoveryId("uncertain-tool-output", turnId, callId));
}

function uncertainOutputCommandId(turnId: TurnId, callId: ToolCallId): CommandId {
  return commandId(namespacedRecoveryId("uncertain-tool-output", turnId, callId));
}

function uncertainOutputCorrelationId(turnId: TurnId, callId: ToolCallId): CorrelationId {
  return correlationId(namespacedRecoveryId("uncertain-tool-output", turnId, callId));
}

function uncertainTurnCommandId(turnId: TurnId): CommandId {
  return commandId(namespacedRecoveryId("uncertain-turn", turnId));
}

function uncertainTurnCorrelationId(turnId: TurnId): CorrelationId {
  return correlationId(namespacedRecoveryId("uncertain-turn", turnId));
}

function namespacedRecoveryId(kind: string, turnId: TurnId, callId?: ToolCallId): string {
  return ["recovery", kind, turnId, callId].filter((part): part is string => Boolean(part)).join(":");
}
