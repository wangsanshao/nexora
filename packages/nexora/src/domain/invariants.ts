import { createToolCallIntentV2, hashCanonicalIntent } from "./canonical-intent.js";
import { parseArtifactReference, parseUserImages } from "./image-input.js";
import {
  computeCompactionBaselineHash,
  computeCompactionCheckpointId,
  describeCompactionCheckpointProblem,
} from "./compaction.js";
import {
  DomainRecordError,
  isTerminalTurnStatus,
  type AgentItem,
  type ModelItem,
  type SamplingStep,
  type ThreadState,
} from "./model.js";
import { describeStepSnapshotCheckpointProblem, isValidatedStepSnapshot } from "./step-snapshot.js";

export interface InvariantViolation {
  readonly code: string;
  readonly message: string;
}

export function checkThreadInvariants(state: ThreadState): readonly InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const add = (code: string, message: string) => violations.push({ code, message });

  if (!Number.isSafeInteger(state.thread.lastRecordSequence) || state.thread.lastRecordSequence <= 0) {
    add("thread.invalidRecordSequence", "Thread lastRecordSequence must be a positive safe integer");
  }
  if (state.thread.lifecycle === "active" && state.thread.archivedAt !== null) {
    add("thread.activeHasArchivedAt", "Active Thread must not have archivedAt");
  }
  if (state.thread.lifecycle === "archived" && state.thread.archivedAt === null) {
    add("thread.archivedMissingTimestamp", "Archived Thread must have archivedAt");
  }

  const turnIds = new Set<string>();
  const turnById = new Map(state.turns.map((turn) => [turn.id, turn]));
  let activeTurnCount = 0;
  for (const turn of state.turns) {
    if (!isTerminalTurnStatus(turn.status)) {
      activeTurnCount += 1;
    }
    if (turnIds.has(turn.id)) {
      add("turn.duplicateId", `Duplicate Turn ID: ${turn.id}`);
    }
    turnIds.add(turn.id);
    if (turn.threadId !== state.thread.id) {
      add("turn.threadMismatch", `Turn ${turn.id} belongs to another Thread`);
    }
    if (turn.status === "failed" && turn.terminalFailure === null) {
      add("turn.failedWithoutFailure", `Failed Turn ${turn.id} must include a failure`);
    }
    if (turn.status === "recoverable" && turn.terminalFailure === null) {
      add("turn.recoverableWithoutFailure", `Recoverable Turn ${turn.id} must include a failure`);
    }
    if (turn.status !== "failed" && turn.status !== "recoverable" && turn.terminalFailure !== null) {
      add("turn.unexpectedFailure", `Turn ${turn.id} must not include a failure in status ${turn.status}`);
    }
    if (turn.status === "interrupted" && turn.interruptionReason === null) {
      add("turn.interruptedWithoutReason", `Interrupted Turn ${turn.id} must include a reason`);
    }
    if (
      turn.status !== "interrupted" &&
      turn.status !== "recoverable" &&
      turn.interruptionReason !== null
    ) {
      add("turn.unexpectedInterruptionReason", `Turn ${turn.id} must not include an interruption reason`);
    }
    if (turn.recoveredFromTurnId !== null) {
      const recoveredFrom = turnById.get(turn.recoveredFromTurnId);
      if (!recoveredFrom || recoveredFrom.status !== "recoverable" || recoveredFrom.id === turn.id) {
        add("turn.invalidRecoverySource", `Turn ${turn.id} must reference a different recoverable Turn`);
      }
    }
  }
  if (activeTurnCount > 1) {
    add("thread.multipleActiveTurns", "Thread must not have more than one active Turn");
  }
  if (state.thread.activeTurnId === null) {
    if (activeTurnCount !== 0) {
      add("thread.missingActiveTurnId", "Thread has an active Turn without activeTurnId");
    }
  } else {
    const activeTurn = turnById.get(state.thread.activeTurnId);
    if (!activeTurn || isTerminalTurnStatus(activeTurn.status)) {
      add("thread.invalidActiveTurnId", "activeTurnId must reference a non-terminal Turn");
    }
  }
  if (state.thread.lifecycle === "archived" && activeTurnCount > 0) {
    add("thread.archivedHasActiveTurn", "Archived Thread must not have an active Turn");
  }

  const modelItemsById = new Map<string, ModelItem>();
  const modelItemIndexesById = new Map<string, number>();
  const toolCallsById = new Map<string, Extract<ModelItem, { readonly type: "tool_call" }>>();
  const toolOutputsByCallId = new Map<string, Extract<ModelItem, { readonly type: "tool_output" }>>();
  state.modelItems.forEach((item, index) => {
    modelItemsById.set(item.id, item);
    if (!modelItemIndexesById.has(item.id)) {
      modelItemIndexesById.set(item.id, index);
    }
  });

  const stepIds = new Set<string>();
  const stepById = new Map(state.samplingSteps.map((step) => [step.id, step]));
  const stepsByTurn = new Map<string, SamplingStep[]>();
  for (const step of state.samplingSteps) {
    if (stepIds.has(step.id)) {
      add("step.duplicateId", `Duplicate SamplingStep ID: ${step.id}`);
    }
    stepIds.add(step.id);
    const turn = state.turns.find((candidate) => candidate.id === step.turnId);
    if (!turn) {
      add("step.missingTurn", `SamplingStep ${step.id} references a missing Turn`);
    } else if (turn.threadId !== step.threadId || step.threadId !== state.thread.id) {
      add("step.threadMismatch", `SamplingStep ${step.id} belongs to another Thread`);
    }
    const existing = stepsByTurn.get(step.turnId) ?? [];
    stepsByTurn.set(step.turnId, [...existing, step]);
    if (!Number.isSafeInteger(step.ordinal) || step.ordinal <= 0) {
      add("step.invalidOrdinal", `SamplingStep ${step.id} has an invalid ordinal`);
    }
    if (
      !Number.isSafeInteger(step.startedRecordSequence) ||
      step.startedRecordSequence <= 0 ||
      step.startedRecordSequence > state.thread.lastRecordSequence
    ) {
      add("step.invalidStartedSequence", `SamplingStep ${step.id} has an invalid start sequence`);
    }
    if (!isValidatedStepSnapshot(step.snapshot)) {
      add("step.invalidSnapshot", `SamplingStep ${step.id} must contain a validated StepSnapshot`);
    } else {
      if (step.snapshot.id !== step.id) {
        add("step.snapshotIdMismatch", `SamplingStep ${step.id} has a mismatched StepSnapshot ID`);
      }
      if (!sameIds(step.snapshot.context.consumedSteerItemIds, step.consumedSteerItemIds)) {
        add(
          "step.snapshotConsumedSteerMismatch",
          `SamplingStep ${step.id} consumed steer IDs do not match its StepSnapshot`,
        );
      }
      let previousContextIndex = -1;
      let previousContextSequence = -1;
      for (const itemId of step.snapshot.context.itemIds) {
        const item = modelItemsById.get(itemId);
        const itemIndex = modelItemIndexesById.get(itemId);
        if (!item || itemIndex === undefined) {
          add(
            "step.snapshotMissingContextItem",
            `SamplingStep ${step.id} StepSnapshot references missing ModelItem ${itemId}`,
          );
          continue;
        }
        if (item.appendedRecordSequence >= step.startedRecordSequence) {
          add(
            "step.snapshotFutureContextItem",
            `SamplingStep ${step.id} StepSnapshot references ModelItem ${itemId} before it existed`,
          );
        }
        if (
          itemIndex <= previousContextIndex ||
          item.appendedRecordSequence <= previousContextSequence
        ) {
          add(
            "step.snapshotContextOrder",
            `SamplingStep ${step.id} StepSnapshot context does not preserve ModelItem append order`,
          );
        }
        previousContextIndex = itemIndex;
        previousContextSequence = item.appendedRecordSequence;
      }
      const checkpointProblem = describeStepSnapshotCheckpointProblem(
        step.snapshot,
        state,
        step.startedRecordSequence,
      );
      if (checkpointProblem) {
        add("step.snapshotCheckpointMismatch", checkpointProblem);
      }
    }
    for (const itemId of step.consumedSteerItemIds) {
      const item = modelItemsById.get(itemId);
      if (!item || item.type !== "user_message" || item.turnId !== step.turnId) {
        add(
          "step.invalidConsumedSteer",
          `SamplingStep ${step.id} consumed steer ${itemId} is not user input for its Turn`,
        );
      } else if (item.appendedRecordSequence >= step.startedRecordSequence) {
        add(
          "step.futureConsumedSteer",
          `SamplingStep ${step.id} consumed steer ${itemId} before it was enqueued`,
        );
      }
    }
    if (
      step.terminalRecordSequence !== null &&
      (!Number.isSafeInteger(step.terminalRecordSequence) ||
        step.terminalRecordSequence <= step.startedRecordSequence ||
        step.terminalRecordSequence > state.thread.lastRecordSequence)
    ) {
      add("step.invalidTerminalSequence", `SamplingStep ${step.id} has an invalid terminal sequence`);
    }
    if (step.status === "failed" && step.terminalFailure === null) {
      add("step.failedWithoutFailure", `Failed SamplingStep ${step.id} must include a failure`);
    }
    if (step.status !== "failed" && step.terminalFailure !== null) {
      add("step.unexpectedFailure", `Non-failed SamplingStep ${step.id} must not include a failure`);
    }
    if (step.status === "active" && (step.endedAt !== null || step.terminalRecordSequence !== null)) {
      add("step.activeHasTerminalData", `Active SamplingStep ${step.id} must not have terminal data`);
    }
    if (step.status !== "active" && (step.endedAt === null || step.terminalRecordSequence === null)) {
      add("step.terminalMissingData", `Terminal SamplingStep ${step.id} must have terminal data`);
    }
  }
  for (const [turnId, steps] of stepsByTurn) {
    steps.forEach((step, index) => {
      if (step.ordinal !== index + 1) {
        add("step.ordinalGap", `Turn ${turnId} SamplingStep ordinals must be continuous from 1`);
      }
    });
    if (steps.filter((step) => step.status === "active").length > 1) {
      add("step.multipleActive", `Turn ${turnId} must not have multiple active SamplingSteps`);
    }
    const turn = state.turns.find((candidate) => candidate.id === turnId);
    if (turn && isTerminalTurnStatus(turn.status) && steps.some((step) => step.status === "active")) {
      add("turn.terminalHasActiveStep", `Terminal Turn ${turnId} must not have an active SamplingStep`);
    }
  }

  const references = new Map<string, ThreadState["artifactReferences"][number]>();
  for (const reference of state.artifactReferences) {
    try {
      const parsed = parseArtifactReference(reference, state.thread.id);
      if (references.has(parsed.artifactId)) add("artifact.duplicateReference", "Duplicate ArtifactReference");
      references.set(parsed.artifactId, parsed);
    } catch { add("artifact.invalidReference", "Invalid ArtifactReference"); }
  }
  const seenModelItemIds = new Set<string>();
  for (const item of state.modelItems) {
    if (item.type === "user_message") {
      try {
        const images = parseUserImages(item.images, state.thread.id);
        if (item.images !== undefined && images.length === 0) {
          add("modelItem.emptyImages", "Empty user images must be omitted");
        }
        for (const image of images) {
          const reference = references.get(image.artifact.artifactId);
          if (!reference || reference.sizeBytes !== image.artifact.sizeBytes
            || reference.relativePath !== image.artifact.relativePath) {
            add("modelItem.missingImageArtifact", "User image must have a consistent ArtifactReference");
          }
        }
      } catch { add("modelItem.invalidImages", "Invalid user image input"); }
    }
    if (seenModelItemIds.has(item.id)) {
      add("modelItem.duplicateId", `Duplicate ModelItem ID: ${item.id}`);
    }
    seenModelItemIds.add(item.id);
    const turn = state.turns.find((candidate) => candidate.id === item.turnId);
    if (!turn || item.threadId !== state.thread.id) {
      add("modelItem.invalidTurn", `ModelItem ${item.id} has an invalid Thread or Turn`);
    }
    if (
      !Number.isSafeInteger(item.appendedRecordSequence) ||
      item.appendedRecordSequence <= 0 ||
      item.appendedRecordSequence > state.thread.lastRecordSequence
    ) {
      add("modelItem.invalidSequence", `ModelItem ${item.id} has an invalid append sequence`);
    }
    if (item.type !== "user_message") {
      const step = state.samplingSteps.find((candidate) => candidate.id === item.stepId);
      if (!step || step.turnId !== item.turnId) {
        add("modelItem.invalidStep", `ModelItem ${item.id} has an invalid SamplingStep`);
      } else if (item.appendedRecordSequence <= step.startedRecordSequence) {
        add("modelItem.beforeStep", `ModelItem ${item.id} was appended before its Step started`);
      } else if (
        item.type !== "tool_output" &&
        step.terminalRecordSequence !== null &&
        item.appendedRecordSequence >= step.terminalRecordSequence
      ) {
        add("modelItem.afterTerminalStep", `ModelItem ${item.id} was appended after Step terminal`);
      } else if (item.type === "tool_output" && step.status === "active") {
        add("toolOutput.activeStep", `Tool output ${item.id} cannot be appended before Step terminal`);
      }
      if (item.type === "tool_call") {
        if (toolCallsById.has(item.callId)) {
          add("toolCall.duplicateCallId", `Duplicate ToolCall ID: ${item.callId}`);
        }
        toolCallsById.set(item.callId, item);
      }
      if (item.type === "tool_output") {
        if (toolOutputsByCallId.has(item.callId)) {
          add("toolOutput.duplicateCallId", `Duplicate Tool output for call ID: ${item.callId}`);
        }
        toolOutputsByCallId.set(item.callId, item);
      }
    }
  }

  for (const output of toolOutputsByCallId.values()) {
    const call = toolCallsById.get(output.callId);
    if (!call) {
      add("toolOutput.missingCall", `Tool output ${output.id} references a missing ToolCall`);
    } else if (call.stepId !== output.stepId || call.turnId !== output.turnId) {
      add("toolOutput.callMismatch", `Tool output ${output.id} does not match its ToolCall`);
    } else if (call.callIndex !== output.callIndex) {
      add("toolOutput.callIndexMismatch", `Tool output ${output.id} callIndex does not match its ToolCall`);
    }
  }

  const toolExecutionsByCallId = new Set<string>();
  for (const execution of state.toolExecutions) {
    if (toolExecutionsByCallId.has(execution.callId)) {
      add("toolExecution.duplicateCallId", `Duplicate Tool execution for call ID: ${execution.callId}`);
    }
    toolExecutionsByCallId.add(execution.callId);
    const call = toolCallsById.get(execution.callId);
    if (execution.executionSchemaVersion === 2) {
      const intent = execution.intent;
      const step = stepById.get(execution.stepId);
      try {
        if (!intent || intent.intentSchemaVersion !== 2 || hashCanonicalIntent(createToolCallIntentV2(intent)) !== execution.intentHash
          || intent.call.threadId !== state.thread.id || intent.call.turnId !== execution.turnId || intent.call.stepId !== execution.stepId
          || intent.call.callId !== execution.callId || intent.call.callIndex !== execution.callIndex
          || intent.tool.name !== execution.name || intent.tool.revision !== execution.toolRevision || intent.argumentsHash !== execution.argumentsHash
          || intent.snapshot.toolCatalogRevision !== step?.snapshot.tools.catalogRevision
          || intent.snapshot.visibleSpecsHash !== step?.snapshot.tools.visibleSpecsHash || intent.policyRevision !== step?.snapshot.policyRevision) {
          add("toolExecution.invalidIntent", `Tool execution ${execution.callId} has invalid intent binding`);
        }
      } catch { add("toolExecution.invalidIntent", `Tool execution ${execution.callId} has invalid intent binding`); }
      for (const [id, purpose] of [[execution.approvalId, "execution"], [execution.metadataLossApprovalId, "metadata-loss"]] as const) {
        if (id === null) continue;
        const approval = state.approvals.find((entry) => entry.approvalId === id);
        if (!approval || approval.status !== "approved" || approval.turnId !== execution.turnId || approval.intentHash !== execution.intentHash
          || approval.intentSchemaVersion !== 2 || (approval.purpose ?? "execution") !== purpose) {
          add("toolExecution.invalidApproval", `Tool execution ${execution.callId} lacks matching approval`);
        }
      }
      if (intent && Array.isArray(intent.metadataLoss) && intent.metadataLoss.length > 0 && !execution.metadataLossApprovalId) {
        add("toolExecution.metadataLossUnapproved", `Tool execution ${execution.callId} lacks independent metadata-loss approval`);
      }
    }
    if (!call) {
      add("toolExecution.missingCall", `Tool execution references a missing ToolCall ${execution.callId}`);
    } else if (
      call.turnId !== execution.turnId ||
      call.stepId !== execution.stepId ||
      call.callIndex !== execution.callIndex ||
      call.name !== execution.name ||
      call.argumentsHash !== execution.argumentsHash
    ) {
      add("toolExecution.callMismatch", `Tool execution ${execution.callId} does not match its ToolCall`);
    }
  }

  for (const call of toolCallsById.values()) {
    const turn = state.turns.find((candidate) => candidate.id === call.turnId);
    if (turn && isTerminalTurnStatus(turn.status) && !toolOutputsByCallId.has(call.callId)) {
      add("toolCall.unresolvedTerminal", `Terminal Turn ${turn.id} has unresolved ToolCall ${call.callId}`);
    }
    const laterStep = state.samplingSteps.find(
      (step) => step.turnId === call.turnId && step.ordinal > (stepById.get(call.stepId)?.ordinal ?? 0),
    );
    if (laterStep && !toolOutputsByCallId.has(call.callId)) {
      add("toolCall.unresolvedBeforeNextStep", `ToolCall ${call.callId} is unresolved before later sampling`);
    }
  }

  const pendingSteerIds = new Set<string>();
  for (const pending of state.pendingSteers) {
    if (pendingSteerIds.has(pending.itemId)) {
      add("steer.duplicatePendingItem", `Duplicate pending steer Item: ${pending.itemId}`);
    }
    pendingSteerIds.add(pending.itemId);
    const item = modelItemsById.get(pending.itemId);
    if (!item || item.type !== "user_message" || item.turnId !== pending.turnId) {
      add("steer.invalidItem", `Pending steer ${pending.itemId} must reference a user ModelItem`);
    }
    if (state.thread.activeTurnId !== pending.turnId) {
      add("steer.inactiveTurn", `Pending steer ${pending.itemId} must belong to the active Turn`);
    }
    if (item && item.appendedRecordSequence !== pending.enqueuedRecordSequence) {
      add("steer.sequenceMismatch", `Pending steer ${pending.itemId} has a sequence mismatch`);
    }
  }

  const agentItemIds = new Set<string>();
  for (const item of state.agentItems) {
    if (agentItemIds.has(item.id)) {
      add("agentItem.duplicateId", `Duplicate AgentItem ID: ${item.id}`);
    }
    agentItemIds.add(item.id);
    if (
      !Number.isSafeInteger(item.appendedRecordSequence) ||
      item.appendedRecordSequence <= 0 ||
      item.appendedRecordSequence > state.thread.lastRecordSequence
    ) {
      add("agentItem.invalidSequence", `AgentItem ${item.id} has an invalid append sequence`);
    }
    const source = modelItemsById.get(item.sourceModelItemId);
    if (!source || source.turnId !== item.turnId || item.threadId !== state.thread.id) {
      add("agentItem.invalidSource", `AgentItem ${item.id} has an invalid source ModelItem`);
    } else if (!matchesAgentItem(source, item)) {
      add("agentItem.projectionMismatch", `AgentItem ${item.id} does not match its source projection`);
    } else if (item.appendedRecordSequence <= source.appendedRecordSequence) {
      add("agentItem.beforeSource", `AgentItem ${item.id} must be appended after its source ModelItem`);
    }
  }

  const checkpointIds = new Set<string>();
  let previousCheckpointId: string | null = null;
  let previousSourceSequence = 0;
  for (const checkpoint of state.checkpoints) {
    const problem = describeCompactionCheckpointProblem(checkpoint);
    if (problem) {
      add("checkpoint.invalid", problem);
    }
    if (checkpointIds.has(checkpoint.checkpointId)) {
      add("checkpoint.duplicateId", `Duplicate compaction checkpoint ID: ${checkpoint.checkpointId}`);
    }
    checkpointIds.add(checkpoint.checkpointId);
    if (checkpoint.previousCheckpointId !== previousCheckpointId) {
      add("checkpoint.brokenChain", `Compaction checkpoint ${checkpoint.checkpointId} does not follow the previous checkpoint`);
    }
    if (checkpoint.sourceRecordSequence <= previousSourceSequence) {
      add("checkpoint.sourceOrder", `Compaction checkpoint ${checkpoint.checkpointId} must advance its source sequence`);
    }
    if (checkpoint.sourceRecordSequence >= state.thread.lastRecordSequence) {
      add("checkpoint.futureSource", `Compaction checkpoint ${checkpoint.checkpointId} references future records`);
    }
    if (
      checkpoint.checkpointId !==
      computeCompactionCheckpointId({
        threadId: state.thread.id,
        sourceRecordSequence: checkpoint.sourceRecordSequence,
        strategy: checkpoint.strategy,
        retainedItemIds: checkpoint.retainedItemIds,
        summarySha256: checkpoint.summary?.sha256 ?? null,
      })
    ) {
      add("checkpoint.idMismatch", `Compaction checkpoint ${checkpoint.checkpointId} does not match its retained window`);
    }
    if (
      checkpoint.baselineHash !==
      computeCompactionBaselineHash({
        sourceRecordSequence: checkpoint.sourceRecordSequence,
        retainedItemIds: checkpoint.retainedItemIds,
        droppedItemIds: checkpoint.droppedItemIds,
        summarySha256: checkpoint.summary?.sha256 ?? null,
        tokenAccounting: checkpoint.tokenAccounting,
      })
    ) {
      add("checkpoint.baselineMismatch", `Compaction checkpoint ${checkpoint.checkpointId} baseline hash is invalid`);
    }
    const covered = state.modelItems.filter(
      (item) => item.appendedRecordSequence <= checkpoint.sourceRecordSequence,
    );
    const coveredIds = new Set(covered.map((item) => item.id));
    const listed = [...checkpoint.retainedItemIds, ...checkpoint.droppedItemIds];
    if (listed.length !== covered.length || !listed.every((id) => coveredIds.has(id))) {
      add("checkpoint.partitionMismatch", `Compaction checkpoint ${checkpoint.checkpointId} must partition covered items`);
    }
    const order = new Map(covered.map((item, index) => [item.id, index]));
    let previousIndex = -1;
    for (const id of checkpoint.retainedItemIds) {
      const index = order.get(id);
      if (index === undefined || index <= previousIndex) {
        add("checkpoint.retainedOrder", `Compaction checkpoint ${checkpoint.checkpointId} retained items are not ordered`);
        break;
      }
      previousIndex = index;
    }
    previousCheckpointId = checkpoint.checkpointId;
    previousSourceSequence = checkpoint.sourceRecordSequence;
  }

  return violations;
}

export function assertThreadInvariants(state: ThreadState): void {
  const violations = checkThreadInvariants(state);
  if (violations.length > 0) {
    throw new DomainRecordError(
      `Thread invariant violation: ${violations.map(({ code }) => code).join(", ")}`,
    );
  }
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function matchesAgentItem(source: ModelItem, item: AgentItem): boolean {
  const typeMatches =
    (source.type === "user_message" && item.type === "userMessage") ||
    (source.type === "assistant_message" && item.type === "agentMessage") ||
    (source.type === "reasoning_summary" && item.type === "reasoningSummary");
  return typeMatches && source.text === item.text;
}
