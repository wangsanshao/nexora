import { isDeepStrictEqual } from "node:util";
import { createToolCallIntentV2, hashCanonicalIntent } from "./canonical-intent.js";
import { hashCanonicalJson } from "./canonical-hash.js";
import {
  ApprovalStateError,
  approveApproval,
  cancelApproval,
  createApprovalRequest,
  denyApproval,
  expireApproval,
  type ApprovalRequest,
} from "./approval.js";
import type { ArtifactReference } from "./artifacts.js";
import {
  computeCompactionBaselineHash,
  computeCompactionCheckpointId,
  describeCompactionCheckpointProblem,
} from "./compaction.js";
import { assertPositiveSafeSequence } from "./envelopes.js";
import { assertThreadInvariants } from "./invariants.js";
import { parseArtifactReference, parseUserImages } from "./image-input.js";
import {
  DomainRecordError,
  assertSamplingStepUsage,
  isTerminalTurnStatus,
  type ActiveTurnStatus,
  type AgentItem,
  type ApprovalProjection,
  type CompactionCheckpoint,
  type ModelItem,
  type SamplingStep,
  type SamplingStepId,
  type SamplingStepUsage,
  type ThreadState,
  type ToolExecution,
  type Turn,
  type TurnId,
} from "./model.js";
import type {
  AgentItemRecordData,
  ModelItemRecordData,
  ThreadRecord,
  ThreadRecordPayload,
} from "./records.js";
import {
  assertStepSnapshotMatchesThreadState,
  parseStoredStepSnapshot,
} from "./step-snapshot.js";

const turnTransitions: Readonly<Record<ActiveTurnStatus, readonly ActiveTurnStatus[]>> = {
  queued: ["preparing"],
  preparing: ["sampling"],
  sampling: ["executingTools", "awaitingApproval", "compacting"],
  executingTools: ["sampling", "awaitingApproval"],
  awaitingApproval: ["executingTools", "sampling"],
  compacting: ["sampling"],
};

interface MutableThreadState {
  thread: ThreadState["thread"];
  turns: Turn[];
  samplingSteps: SamplingStep[];
  modelItems: ModelItem[];
  agentItems: AgentItem[];
  pendingSteers: ThreadState["pendingSteers"][number][];
  toolExecutions: ToolExecution[];
  artifactReferences: ArtifactReference[];
  approvals: ApprovalProjection[];
  checkpoints: CompactionCheckpoint[];
}

/**
 * Applies records incrementally while keeping mutable indexes private to the owner.
 * `state()` always returns a detached snapshot, so callers cannot mutate reducer state.
 */
export class ThreadRecordReducer {
  readonly #recordIds = new Set<string>();
  readonly #turnIndexes = new Map<string, number>();
  readonly #stepIndexes = new Map<string, number>();
  readonly #modelItems = new Map<string, ModelItem>();
  readonly #agentItemIds = new Set<string>();
  readonly #toolCalls = new Map<string, Extract<ModelItem, { readonly type: "tool_call" }>>();
  readonly #toolOutputsByCallId = new Set<string>();
  readonly #toolExecutionsByCallId = new Set<string>();
  readonly #approvalIndexes = new Map<string, number>();
  readonly #stepCountByTurn = new Map<string, number>();
  readonly #activeStepByTurn = new Map<string, SamplingStepId>();
  #state: MutableThreadState | undefined;

  apply(record: ThreadRecord): void {
    if (this.#recordIds.has(record.recordId)) {
      throw new DomainRecordError(`Duplicate recordId: ${record.recordId}`);
    }
    this.#applyRecord(record);
    this.#recordIds.add(record.recordId);
  }

  state(): ThreadState {
    if (!this.#state) {
      throw new DomainRecordError("No Thread records have been applied");
    }
    return cloneThreadState(this.#state);
  }

  assertValid(): void {
    assertThreadInvariants(this.state());
  }

  #applyRecord(record: ThreadRecord): void {
    assertPositiveSafeSequence(record.recordSequence, "recordSequence");
    if (!this.#state) {
      this.#createThread(record);
      return;
    }
    const state = this.#state;
    if (record.threadId !== state.thread.id) {
      throw new DomainRecordError("DurableRecord belongs to another Thread");
    }
    if (record.recordSequence !== state.thread.lastRecordSequence + 1) {
      throw new DomainRecordError(
        `Expected recordSequence ${state.thread.lastRecordSequence + 1}, received ${record.recordSequence}`,
      );
    }
    if (state.thread.lifecycle === "archived") {
      throw new DomainRecordError("Archived Thread cannot accept new DurableRecords");
    }

    this.#applyPayload(record);
    state.thread = { ...state.thread, lastRecordSequence: record.recordSequence };
  }

  #createThread(record: ThreadRecord): void {
    if (record.recordSequence !== 1) {
      throw new DomainRecordError("The first Thread recordSequence must be 1");
    }
    if (record.payload.type !== "thread.created") {
      throw new DomainRecordError("The first DurableRecord must be thread.created");
    }
    if (record.payload.configRevision.length === 0) {
      throw new DomainRecordError("Thread configRevision must not be empty");
    }
    this.#state = {
      thread: {
        id: record.threadId,
        lifecycle: "active",
        activeTurnId: null,
        createdAt: record.recordedAt,
        archivedAt: null,
        configRevision: record.payload.configRevision,
        lastRecordSequence: 1,
      },
      turns: [],
      samplingSteps: [],
      modelItems: [],
      agentItems: [],
      pendingSteers: [],
      toolExecutions: [],
      artifactReferences: [],
      approvals: [],
      checkpoints: [],
    };
  }

  #applyPayload(record: ThreadRecord): void {
    const payload = record.payload;
    switch (payload.type) {
      case "thread.created":
        throw new DomainRecordError("Thread cannot be created more than once");
      case "thread.archived":
        this.#archiveThread(record.recordedAt);
        return;
      case "turn.queued":
        this.#queueTurn(payload.turnId, null, record.recordedAt);
        return;
      case "turn.steerQueued":
        this.#queueSteer(payload, record.recordSequence);
        return;
      case "turn.recoveryQueued":
        this.#queueTurn(payload.turnId, payload.recoveredFromTurnId, record.recordedAt);
        return;
      case "turn.phaseChanged":
        this.#changeTurnPhase(payload, record.recordedAt);
        return;
      case "turn.completed":
        this.#completeTurn(payload.turnId, record.recordedAt);
        return;
      case "turn.failed":
        this.#failTurn(
          payload.turnId,
          payload.failure,
          record.recordedAt,
          record.recordSequence,
        );
        return;
      case "turn.interrupted":
        this.#interruptTurn(
          payload.turnId,
          payload.reason,
          record.recordedAt,
          record.recordSequence,
        );
        return;
      case "turn.recoverable":
        this.#markTurnRecoverable(
          payload.turnId,
          payload.failure,
          payload.interruptionReason,
          record.recordedAt,
          record.recordSequence,
        );
        return;
      case "samplingStep.started":
        this.#startSamplingStep(payload, record.recordedAt, record.recordSequence);
        return;
      case "samplingStep.completed":
        this.#endSamplingStep(
          payload.turnId,
          payload.stepId,
          "completed",
          null,
          record.recordedAt,
          record.recordSequence,
          {
            usage: payload.usage ?? null,
            requestId: payload.requestId ?? null,
          },
        );
        return;
      case "samplingStep.failed":
        this.#endSamplingStep(
          payload.turnId,
          payload.stepId,
          "failed",
          payload.failure,
          record.recordedAt,
          record.recordSequence,
          { usage: null, requestId: null },
        );
        return;
      case "toolExecution.started":
        this.#startToolExecution(payload, record.recordedAt, record.recordSequence);
        return;
      case "modelItem.appended":
        this.#appendModelItem(projectModelItem(payload.item, record.recordSequence));
        return;
      case "agentItem.appended":
        this.#appendAgentItem(projectAgentItem(payload.item, record.recordSequence));
        return;
      case "artifact.referenced":
        this.#appendArtifactReference(payload.reference);
        return;
      case "context.compacted":
        this.#applyCompactionCheckpoint(payload.checkpoint, record.recordSequence);
        return;
      case "approval.requested":
        this.#requestApproval(payload, record.recordedAt);
        return;
      case "approval.resolved":
        this.#resolveApproval(payload, record.recordedAt);
        return;
    }
  }

  #applyCompactionCheckpoint(checkpoint: CompactionCheckpoint, recordSequence: number): void {
    const state = this.#requireState();
    const problem = describeCompactionCheckpointProblem(checkpoint);
    if (problem) {
      throw new DomainRecordError(problem);
    }
    const activeTurnId = state.thread.activeTurnId;
    const turnStepCount = activeTurnId === null
      ? 0
      : state.samplingSteps.filter((step) => step.turnId === activeTurnId).length;
    if (checkpoint.phase === "pre_turn" && turnStepCount > 0) {
      throw new DomainRecordError("Pre-turn compaction must precede the first SamplingStep of the Turn");
    }
    if (checkpoint.phase === "mid_turn" && turnStepCount === 0) {
      throw new DomainRecordError("Mid-turn compaction requires a prior SamplingStep");
    }
    if (checkpoint.sourceRecordSequence >= recordSequence) {
      throw new DomainRecordError("Compaction checkpoint must reference earlier records");
    }
    const summarySha256 = checkpoint.summary?.sha256 ?? null;
    const expectedId = computeCompactionCheckpointId({
      threadId: state.thread.id,
      sourceRecordSequence: checkpoint.sourceRecordSequence,
      strategy: checkpoint.strategy,
      retainedItemIds: checkpoint.retainedItemIds,
      summarySha256,
    });
    if (checkpoint.checkpointId !== expectedId) {
      throw new DomainRecordError("Compaction checkpoint ID does not match its retained window");
    }
    const expectedBaseline = computeCompactionBaselineHash({
      sourceRecordSequence: checkpoint.sourceRecordSequence,
      retainedItemIds: checkpoint.retainedItemIds,
      droppedItemIds: checkpoint.droppedItemIds,
      summarySha256,
      tokenAccounting: checkpoint.tokenAccounting,
    });
    if (checkpoint.baselineHash !== expectedBaseline) {
      throw new DomainRecordError("Compaction checkpoint baseline hash does not match its partition");
    }
    const previous = state.checkpoints.at(-1)?.checkpointId ?? null;
    if (checkpoint.previousCheckpointId !== previous) {
      throw new DomainRecordError("Compaction checkpoint chain is broken");
    }
    const covered = state.modelItems.filter((item) => item.appendedRecordSequence <= checkpoint.sourceRecordSequence);
    const coveredIds = new Set(covered.map((item) => item.id));
    const listed = [...checkpoint.retainedItemIds, ...checkpoint.droppedItemIds];
    if (listed.length !== covered.length || !listed.every((id) => coveredIds.has(id))) {
      throw new DomainRecordError("Compaction checkpoint must partition every item up to its source record");
    }
    const order = new Map(covered.map((item, index) => [item.id, index]));
    let previousIndex = -1;
    for (const id of checkpoint.retainedItemIds) {
      const index = order.get(id)!;
      if (index <= previousIndex) {
        throw new DomainRecordError("Compaction checkpoint retained items must keep their original order");
      }
      previousIndex = index;
    }
    state.checkpoints = [...state.checkpoints, structuredClone(checkpoint) as CompactionCheckpoint];
  }

  #archiveThread(recordedAt: string): void {
    const state = this.#requireState();
    if (state.thread.activeTurnId !== null) {
      throw new DomainRecordError("Thread cannot be archived while a Turn is active");
    }
    state.thread = { ...state.thread, lifecycle: "archived", archivedAt: recordedAt };
  }

  #queueTurn(id: TurnId, recoveredFromTurnId: TurnId | null, recordedAt: string): void {
    const state = this.#requireState();
    if (state.thread.activeTurnId !== null) {
      throw new DomainRecordError("Thread already has an active Turn");
    }
    if (this.#turnIndexes.has(id)) {
      throw new DomainRecordError(`Duplicate Turn ID: ${id}`);
    }
    if (recoveredFromTurnId !== null) {
      const recoveredIndex = this.#turnIndexes.get(recoveredFromTurnId);
      const recoveredTurn = recoveredIndex === undefined ? undefined : state.turns[recoveredIndex];
      if (!recoveredTurn || recoveredTurn.status !== "recoverable") {
        throw new DomainRecordError("Recovered Turn must reference a recoverable Turn");
      }
    }
    const turn: Turn = {
      id,
      threadId: state.thread.id,
      status: "queued",
      createdAt: recordedAt,
      updatedAt: recordedAt,
      recoveredFromTurnId,
      interruptionReason: null,
      terminalFailure: null,
    };
    this.#turnIndexes.set(id, state.turns.length);
    state.turns.push(turn);
    state.thread = { ...state.thread, activeTurnId: id };
  }

  #queueSteer(
    payload: Extract<ThreadRecordPayload, { type: "turn.steerQueued" }>,
    recordSequence: number,
  ): void {
    const turn = this.#requireActiveTurn(payload.turnId);
    if (payload.item.turnId !== turn.id) {
      throw new DomainRecordError("Steer ModelItem belongs to another Turn");
    }
    const item = projectModelItem(payload.item, recordSequence);
    this.#appendModelItem(item);
    this.#requireState().pendingSteers.push({
      itemId: item.id,
      turnId: turn.id,
      enqueuedRecordSequence: recordSequence,
    });
  }

  #changeTurnPhase(
    payload: Extract<ThreadRecordPayload, { type: "turn.phaseChanged" }>,
    recordedAt: string,
  ): void {
    const turn = this.#requireActiveTurn(payload.turnId);
    if (turn.status !== payload.from) {
      throw new DomainRecordError(`Turn phase mismatch: expected ${turn.status}, received ${payload.from}`);
    }
    if (!turnTransitions[payload.from].includes(payload.to)) {
      throw new DomainRecordError(`Illegal Turn transition: ${payload.from} -> ${payload.to}`);
    }
    if (turn.status === "sampling" && this.#activeStepByTurn.has(turn.id)) {
      throw new DomainRecordError("Turn cannot leave sampling while a SamplingStep is active");
    }
    if (payload.from === "executingTools" && payload.to === "sampling") {
      this.#assertNoUnresolvedToolCalls(turn.id);
    }
    this.#replaceTurn({ ...turn, status: payload.to, updatedAt: recordedAt });
  }

  #completeTurn(id: TurnId, recordedAt: string): void {
    const turn = this.#requireActiveTurn(id);
    if (turn.status !== "sampling") {
      throw new DomainRecordError("Turn can only complete from sampling");
    }
    this.#assertNoActiveStep(id);
    this.#assertNoUnresolvedToolCalls(id);
    if (this.#requireState().pendingSteers.length > 0) {
      throw new DomainRecordError("Turn cannot complete with pending steer input");
    }
    this.#terminalTurn({ ...turn, status: "completed", updatedAt: recordedAt });
  }

  #failTurn(
    id: TurnId,
    failure: { readonly code: string; readonly message: string },
    recordedAt: string,
    recordSequence: number,
  ): void {
    const turn = this.#requireActiveTurn(id);
    assertFailure(failure);
    this.#failActiveStep(id, failure, recordedAt, recordSequence);
    this.#terminalTurn({
      ...turn,
      status: "failed",
      updatedAt: recordedAt,
      terminalFailure: { ...failure },
    });
  }

  #interruptTurn(
    id: TurnId,
    reason: Extract<ThreadRecordPayload, { type: "turn.interrupted" }>["reason"],
    recordedAt: string,
    recordSequence: number,
  ): void {
    const turn = this.#requireActiveTurn(id);
    this.#interruptActiveStep(id, recordedAt, recordSequence);
    this.#terminalTurn({
      ...turn,
      status: "interrupted",
      updatedAt: recordedAt,
      interruptionReason: reason,
      terminalFailure: null,
    });
  }

  #markTurnRecoverable(
    id: TurnId,
    failure: { readonly code: string; readonly message: string },
    interruptionReason: Extract<ThreadRecordPayload, { type: "turn.recoverable" }>["interruptionReason"],
    recordedAt: string,
    recordSequence: number,
  ): void {
    const turn = this.#requireActiveTurn(id);
    assertFailure(failure);
    this.#assertNoUnresolvedToolCalls(id);
    this.#interruptActiveStep(id, recordedAt, recordSequence);
    this.#terminalTurn({
      ...turn,
      status: "recoverable",
      updatedAt: recordedAt,
      interruptionReason,
      terminalFailure: { ...failure },
    });
  }

  #interruptActiveStep(turnId: TurnId, recordedAt: string, recordSequence: number): void {
    const activeStepId = this.#activeStepByTurn.get(turnId);
    if (!activeStepId) {
      return;
    }
    const step = this.#requireStep(activeStepId);
    this.#replaceStep({
      ...step,
      status: "interrupted",
      endedAt: recordedAt,
      terminalRecordSequence: recordSequence,
      terminalFailure: null,
    });
    this.#activeStepByTurn.delete(turnId);
  }

  #failActiveStep(
    turnId: TurnId,
    failure: { readonly code: string; readonly message: string },
    recordedAt: string,
    recordSequence: number,
  ): void {
    const activeStepId = this.#activeStepByTurn.get(turnId);
    if (!activeStepId) {
      return;
    }
    const step = this.#requireStep(activeStepId);
    this.#replaceStep({
      ...step,
      status: "failed",
      endedAt: recordedAt,
      terminalRecordSequence: recordSequence,
      terminalFailure: { ...failure },
    });
    this.#activeStepByTurn.delete(turnId);
  }

  #startSamplingStep(
    payload: Extract<ThreadRecordPayload, { type: "samplingStep.started" }>,
    recordedAt: string,
    recordSequence: number,
  ): void {
    const snapshot = parseStoredStepSnapshot(payload.snapshot);
    const state = this.#requireState();
    const turn = this.#requireActiveTurn(payload.turnId);
    if (payload.stepId !== snapshot.id) {
      throw new DomainRecordError("SamplingStep ID must match its StepSnapshot ID");
    }
    if (!sameIds(payload.consumedSteerItemIds, snapshot.context.consumedSteerItemIds)) {
      throw new DomainRecordError(
        "SamplingStep consumed steer item IDs must match its StepSnapshot",
      );
    }
    if (turn.status !== "sampling") {
      throw new DomainRecordError("SamplingStep can only start while Turn is sampling");
    }
    if (this.#stepIndexes.has(payload.stepId)) {
      throw new DomainRecordError(`Duplicate SamplingStep ID: ${payload.stepId}`);
    }
    this.#assertNoActiveStep(turn.id);
    const expectedOrdinal = (this.#stepCountByTurn.get(turn.id) ?? 0) + 1;
    if (payload.ordinal !== expectedOrdinal) {
      throw new DomainRecordError(
        `Expected SamplingStep ordinal ${expectedOrdinal}, received ${payload.ordinal}`,
      );
    }
    const pendingIds = state.pendingSteers.map(({ itemId }) => itemId);
    if (!sameIds(payload.consumedSteerItemIds, pendingIds)) {
      throw new DomainRecordError("SamplingStep must consume all pending steer input in FIFO order");
    }
    assertStepSnapshotMatchesThreadState(snapshot, state, turn.id, recordSequence);
    const modelItemsById = new Map(state.modelItems.map((item) => [item.id, item]));
    for (const itemId of snapshot.context.itemIds) {
      const item = modelItemsById.get(itemId);
      if (!item || item.appendedRecordSequence >= recordSequence) {
        throw new DomainRecordError(
          "StepSnapshot context can only reference ModelItems appended before its record",
        );
      }
    }
    for (const itemId of snapshot.context.consumedSteerItemIds) {
      const item = modelItemsById.get(itemId);
      if (
        !item ||
        item.type !== "user_message" ||
        item.turnId !== turn.id ||
        item.appendedRecordSequence >= recordSequence
      ) {
        throw new DomainRecordError(
          "StepSnapshot consumed steer input must reference prior user input for its Turn",
        );
      }
    }
    const step: SamplingStep = {
      id: payload.stepId,
      threadId: state.thread.id,
      turnId: turn.id,
      ordinal: payload.ordinal,
      snapshot,
      consumedSteerItemIds: [...payload.consumedSteerItemIds],
      status: "active",
      startedAt: recordedAt,
      startedRecordSequence: recordSequence,
      endedAt: null,
      terminalRecordSequence: null,
      terminalFailure: null,
      usage: null,
      requestId: null,
    };
    this.#stepIndexes.set(step.id, state.samplingSteps.length);
    this.#stepCountByTurn.set(turn.id, expectedOrdinal);
    this.#activeStepByTurn.set(turn.id, step.id);
    state.samplingSteps.push(step);
    state.pendingSteers = [];
  }

  #endSamplingStep(
    turnId: TurnId,
    stepId: SamplingStepId,
    status: "completed" | "failed",
    failure: { readonly code: string; readonly message: string } | null,
    recordedAt: string,
    recordSequence: number,
    accounting: { readonly usage: SamplingStepUsage | null; readonly requestId: string | null },
  ): void {
    const turn = this.#requireActiveTurn(turnId);
    if (turn.status !== "sampling") {
      throw new DomainRecordError("SamplingStep can only end while Turn is sampling");
    }
    const step = this.#requireStep(stepId);
    if (step.turnId !== turn.id || step.status !== "active") {
      throw new DomainRecordError("SamplingStep is not the active Step for this Turn");
    }
    if (status === "failed") {
      if (!failure) {
        throw new DomainRecordError("Failed SamplingStep must include a failure");
      }
      assertFailure(failure);
    }
    if (accounting.usage !== null) {
      try {
        assertSamplingStepUsage(accounting.usage);
      } catch (error) {
        throw new DomainRecordError(
          error instanceof Error ? `SamplingStep usage is invalid: ${error.message}` : "SamplingStep usage is invalid",
        );
      }
    }
    this.#replaceStep({
      ...step,
      status,
      endedAt: recordedAt,
      terminalRecordSequence: recordSequence,
      terminalFailure: failure ? { ...failure } : null,
      usage: accounting.usage ? { ...accounting.usage } : null,
      requestId: accounting.requestId,
    });
    this.#activeStepByTurn.delete(turn.id);
  }

  #appendModelItem(item: ModelItem): void {
    const state = this.#requireState();
    const turn = this.#requireActiveTurn(item.turnId);
    if (item.threadId !== state.thread.id) {
      throw new DomainRecordError("ModelItem belongs to another Thread");
    }
    if (this.#modelItems.has(item.id)) {
      throw new DomainRecordError(`Duplicate ModelItem ID: ${item.id}`);
    }
    if (item.type !== "user_message") {
      const step = this.#requireStep(item.stepId);
      if (step.turnId !== turn.id) {
        throw new DomainRecordError("ModelItem SamplingStep belongs to another Turn");
      }
      if (item.type === "tool_output") {
        if (turn.status !== "executingTools") {
          throw new DomainRecordError("Tool outputs can only be appended while Turn is executing tools");
        }
        const call = this.#toolCalls.get(item.callId);
        if (!call || call.turnId !== turn.id || call.stepId !== item.stepId) {
          throw new DomainRecordError("Tool output must reference an accepted tool call");
        }
        if (call.callIndex !== item.callIndex) {
          throw new DomainRecordError("Tool output callIndex must match its tool call");
        }
        if (this.#toolOutputsByCallId.has(item.callId)) {
          throw new DomainRecordError(`Duplicate Tool output for call ID: ${item.callId}`);
        }
        this.#toolOutputsByCallId.add(item.callId);
      } else {
        if (step.status !== "active") {
          throw new DomainRecordError("Terminal SamplingStep cannot accept ModelItems");
        }
        if (turn.status !== "sampling") {
          throw new DomainRecordError("Sampling ModelItems require an active SamplingStep");
        }
        if (item.type === "tool_call") {
          assertNonNegativeSafeInteger(item.callIndex, "tool callIndex");
          assertNonNegativeSafeInteger(item.providerOutputIndex, "provider output index");
          if (this.#toolCalls.has(item.callId)) {
            throw new DomainRecordError(`Duplicate ToolCall ID: ${item.callId}`);
          }
          this.#toolCalls.set(item.callId, item);
        }
      }
    }
    const imageReferences = item.type === "user_message"
      ? this.#stageArtifactReferences((item.images ?? []).map((image) => image.artifact))
      : [];
    this.#modelItems.set(item.id, item);
    state.modelItems.push(item);
    state.artifactReferences.push(...imageReferences);
  }

  #startToolExecution(
    payload: Extract<ThreadRecordPayload, { readonly type: "toolExecution.started" }>,
    recordedAt: string,
    recordSequence: number,
  ): void {
    const state = this.#requireState();
    const turn = this.#requireActiveTurn(payload.turnId);
    if (turn.status !== "executingTools") {
      throw new DomainRecordError("Tool execution can only start while Turn is executing tools");
    }
    const step = this.#requireStep(payload.stepId);
    if (step.turnId !== turn.id || step.status !== "completed") {
      throw new DomainRecordError("Tool execution must reference a completed SamplingStep");
    }
    const call = this.#toolCalls.get(payload.callId);
    if (!call || call.stepId !== payload.stepId || call.turnId !== turn.id) {
      throw new DomainRecordError("Tool execution must reference an accepted tool call");
    }
    if (call.callIndex !== payload.callIndex || call.name !== payload.name) {
      throw new DomainRecordError("Tool execution must match its tool call");
    }
    if (call.argumentsHash !== payload.argumentsHash) {
      throw new DomainRecordError("Tool execution argumentsHash must match its tool call");
    }
    if (this.#toolOutputsByCallId.has(payload.callId)) {
      throw new DomainRecordError("Terminal tool call cannot start execution");
    }
    if (payload.executionSchemaVersion === 2) {
      try {
        const intent = payload.intent;
        if (!intent || intent.intentSchemaVersion !== 2 || payload.approvalId === undefined || payload.metadataLossApprovalId === undefined) {
          throw new DomainRecordError("Version 2 Tool execution requires its intent and approval bindings");
        }
        const validated = createToolCallIntentV2(intent);
        if (!isDeepStrictEqual(validated, intent) || hashCanonicalIntent(validated) !== payload.intentHash) {
          throw new DomainRecordError("Tool execution canonical intent hash does not match");
        }
        if (intent.call.threadId !== state.thread.id || intent.call.turnId !== turn.id || intent.call.stepId !== step.id
          || intent.call.callId !== call.callId || intent.call.callIndex !== call.callIndex
          || intent.tool.name !== payload.name || intent.tool.revision !== payload.toolRevision
          || intent.argumentsHash !== call.argumentsHash || !isDeepStrictEqual(intent.arguments, JSON.parse(call.argumentsJson))) {
          throw new DomainRecordError("Tool execution intent does not match accepted call");
        }
        if (hashCanonicalJson(JSON.parse(call.argumentsJson)) !== call.argumentsHash
          || intent.snapshot.toolCatalogRevision !== step.snapshot.tools.catalogRevision
          || intent.snapshot.visibleSpecsHash !== step.snapshot.tools.visibleSpecsHash
          || !step.snapshot.tools.entries.some((entry) => entry.name === intent.tool.name && entry.revision === intent.tool.revision)
          || intent.policyRevision !== step.snapshot.policyRevision
          || !isDeepStrictEqual(intent.environment, { cwd: step.snapshot.environment.cwd, workspaceRoots: step.snapshot.environment.workspaceRoots, platform: step.snapshot.environment.platform })) {
          throw new DomainRecordError("Tool execution intent does not match captured snapshot");
        }
        for (const [id, purpose] of [[payload.approvalId, "execution"], [payload.metadataLossApprovalId, "metadata-loss"]] as const) {
          if (id === null) continue;
          const approval = state.approvals.find((entry) => entry.approvalId === id);
          if (!approval || approval.status !== "approved" || approval.turnId !== turn.id
            || approval.intentHash !== payload.intentHash || approval.intentSchemaVersion !== 2
            || (approval.purpose ?? "execution") !== purpose) {
            throw new DomainRecordError("Tool execution requires approval of the same intent and purpose");
          }
        }
        if (intent.metadataLoss.length > 0 && payload.metadataLossApprovalId === null) {
          throw new DomainRecordError("Tool execution metadata loss requires independent approval");
        }
      } catch (error) {
        if (error instanceof DomainRecordError) throw error;
        throw new DomainRecordError(error instanceof Error ? error.message : "Invalid Tool execution intent");
      }
    } else if ((payload.executionSchemaVersion !== undefined && payload.executionSchemaVersion !== 1)
      || payload.intent !== undefined || payload.intentHash !== undefined || payload.approvalId !== undefined || payload.metadataLossApprovalId !== undefined) {
      throw new DomainRecordError("Unsupported Tool execution binding schema");
    }
    if (this.#toolExecutionsByCallId.has(payload.callId)) {
      throw new DomainRecordError(`Duplicate Tool execution for call ID: ${payload.callId}`);
    }
    this.#toolExecutionsByCallId.add(payload.callId);
    state.toolExecutions.push({
      threadId: state.thread.id,
      turnId: turn.id,
      stepId: payload.stepId,
      callId: payload.callId,
      callIndex: payload.callIndex,
      name: payload.name,
      toolRevision: payload.toolRevision,
      argumentsHash: payload.argumentsHash,
      ...(payload.executionSchemaVersion !== undefined ? { executionSchemaVersion: payload.executionSchemaVersion } : {}),
      ...(payload.intent ? { intent: structuredClone(payload.intent) } : {}),
      ...(payload.intentHash ? { intentHash: payload.intentHash } : {}),
      ...(payload.approvalId !== undefined ? { approvalId: payload.approvalId } : {}),
      ...(payload.metadataLossApprovalId !== undefined ? { metadataLossApprovalId: payload.metadataLossApprovalId } : {}),
      startedAt: recordedAt,
      startedRecordSequence: recordSequence,
    });
  }

  #appendAgentItem(item: AgentItem): void {
    const state = this.#requireState();
    this.#requireActiveTurn(item.turnId);
    if (item.threadId !== state.thread.id) {
      throw new DomainRecordError("AgentItem belongs to another Thread");
    }
    if (this.#agentItemIds.has(item.id)) {
      throw new DomainRecordError(`Duplicate AgentItem ID: ${item.id}`);
    }
    const source = this.#modelItems.get(item.sourceModelItemId);
    if (!source || source.turnId !== item.turnId) {
      throw new DomainRecordError("AgentItem source ModelItem is missing or belongs to another Turn");
    }
    if (!agentItemMatchesSource(source, item)) {
      throw new DomainRecordError("AgentItem does not match its source ModelItem");
    }
    this.#agentItemIds.add(item.id);
    state.agentItems.push(item);
  }

  #appendArtifactReference(reference: ArtifactReference): void {
    const state = this.#requireState();
    if (reference.schemaVersion !== 1) {
      throw new DomainRecordError("Unsupported ArtifactReference schema version");
    }
    if (reference.threadId !== state.thread.id) {
      throw new DomainRecordError("ArtifactReference belongs to another Thread");
    }
    if (reference.artifactId !== reference.hash) {
      throw new DomainRecordError("ArtifactReference artifactId must match hash");
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(reference.hash)) {
      throw new DomainRecordError("ArtifactReference hash must be a sha256 hex digest");
    }
    if (!Number.isSafeInteger(reference.sizeBytes) || reference.sizeBytes < 0) {
      throw new DomainRecordError("ArtifactReference size must be a non-negative safe integer");
    }
    if (state.artifactReferences.some((existing) => existing.artifactId === reference.artifactId)) {
      throw new DomainRecordError(`Duplicate Artifact reference: ${reference.artifactId}`);
    }
    state.artifactReferences.push(...this.#stageArtifactReferences([reference]));
  }

  #stageArtifactReferences(references: readonly ArtifactReference[]): ArtifactReference[] {
    const state = this.#requireState();
    const known = new Map(state.artifactReferences.map((reference) => [reference.artifactId, reference]));
    const additions: ArtifactReference[] = [];
    for (const reference of references) {
      let parsed: ArtifactReference;
      try { parsed = parseArtifactReference(reference, state.thread.id); }
      catch { throw new DomainRecordError("Invalid ArtifactReference"); }
      const existing = known.get(parsed.artifactId);
      if (existing && !isDeepStrictEqual(existing, parsed)) {
        throw new DomainRecordError("Conflicting ArtifactReference");
      }
      if (!existing) {
        known.set(parsed.artifactId, parsed);
        additions.push(parsed);
      }
    }
    return additions;
  }

  #requestApproval(payload: Extract<ThreadRecordPayload, { readonly type: "approval.requested" }>, recordedAt: string): void {
    const state = this.#requireState();
    const turn = this.#requireActiveTurn(payload.turnId);
    if (turn.status !== "awaitingApproval") {
      throw new DomainRecordError("Approval can only be requested while awaiting approval");
    }
    if (this.#approvalIndexes.has(payload.approvalId)) {
      throw new DomainRecordError(`Duplicate Approval ID: ${payload.approvalId}`);
    }
    try {
      const request = createApprovalRequest({
        approvalId: payload.approvalId,
        intentHash: payload.intentHash,
        intentSchemaVersion: payload.intentSchemaVersion,
        ...(payload.purpose !== undefined ? { purpose: payload.purpose } : {}),
        requestedAt: recordedAt,
        summary: payload.summary,
      });
      state.approvals.push(toApprovalProjection(request, state.thread.id, payload.turnId));
      this.#approvalIndexes.set(payload.approvalId, state.approvals.length - 1);
    } catch (error) {
      throw domainRecordErrorFromApproval(error);
    }
  }

  #resolveApproval(payload: Extract<ThreadRecordPayload, { readonly type: "approval.resolved" }>, recordedAt: string): void {
    const state = this.#requireState();
    const index = this.#approvalIndexes.get(payload.approvalId);
    const existing = index === undefined ? undefined : state.approvals[index];
    if (index === undefined || !existing) {
      throw new DomainRecordError(`Approval does not exist: ${payload.approvalId}`);
    }
    if (existing.turnId !== payload.turnId) {
      throw new DomainRecordError("Approval resolution Turn does not match request");
    }
    try {
      const request = approvalProjectionToRequest(existing);
      const input = {
        approvalId: payload.approvalId,
        intentHash: payload.intentHash,
        resolvedAt: recordedAt,
        reason: payload.reason,
      };
      const resolved = (() => {
        switch (payload.status) {
          case "approved":
            return approveApproval(request, input);
          case "denied":
            return denyApproval(request, input);
          case "cancelled":
            return cancelApproval(request, input);
          case "expired":
            return expireApproval(request, input);
        }
      })();
      state.approvals[index] = toApprovalProjection(resolved, existing.threadId, existing.turnId);
    } catch (error) {
      throw domainRecordErrorFromApproval(error);
    }
  }

  #requireActiveTurn(id: TurnId): Turn {
    const state = this.#requireState();
    const index = this.#turnIndexes.get(id);
    const turn = index === undefined ? undefined : state.turns[index];
    if (!turn || state.thread.activeTurnId !== id || isTerminalTurnStatus(turn.status)) {
      throw new DomainRecordError(`Turn is not active: ${id}`);
    }
    return turn;
  }

  #requireStep(id: SamplingStepId): SamplingStep {
    const state = this.#requireState();
    const index = this.#stepIndexes.get(id);
    const step = index === undefined ? undefined : state.samplingSteps[index];
    if (!step) {
      throw new DomainRecordError(`SamplingStep does not exist: ${id}`);
    }
    return step;
  }

  #assertNoActiveStep(turnId: TurnId): void {
    if (this.#activeStepByTurn.has(turnId)) {
      throw new DomainRecordError("Turn cannot become terminal while a SamplingStep is active");
    }
  }

  #assertNoUnresolvedToolCalls(turnId: TurnId): void {
    for (const call of this.#toolCalls.values()) {
      if (call.turnId === turnId && !this.#toolOutputsByCallId.has(call.callId)) {
        throw new DomainRecordError("Turn has unresolved tool calls");
      }
    }
  }

  #replaceTurn(replacement: Turn): void {
    const state = this.#requireState();
    const index = this.#turnIndexes.get(replacement.id);
    if (index === undefined) {
      throw new DomainRecordError(`Turn does not exist: ${replacement.id}`);
    }
    state.turns[index] = replacement;
  }

  #replaceStep(replacement: SamplingStep): void {
    const state = this.#requireState();
    const index = this.#stepIndexes.get(replacement.id);
    if (index === undefined) {
      throw new DomainRecordError(`SamplingStep does not exist: ${replacement.id}`);
    }
    state.samplingSteps[index] = replacement;
  }

  #terminalTurn(replacement: Turn): void {
    const state = this.#requireState();
    this.#replaceTurn(replacement);
    state.pendingSteers = [];
    state.thread = { ...state.thread, activeTurnId: null };
  }

  #requireState(): MutableThreadState {
    if (!this.#state) {
      throw new DomainRecordError("Thread has not been created");
    }
    return this.#state;
  }
}

function toApprovalProjection(request: ApprovalRequest, threadId: ThreadState["thread"]["id"], turnId: TurnId): ApprovalProjection {
  return {
    approvalId: request.approvalId,
    threadId,
    turnId,
    intentHash: request.intentHash,
    intentSchemaVersion: request.intentSchemaVersion,
    ...(request.purpose ? { purpose: request.purpose } : {}),
    status: request.status,
    requestedAt: request.requestedAt,
    resolvedAt: request.resolvedAt,
    summary: structuredClone(request.summary) as ApprovalRequest["summary"],
    resolutionReason: request.resolutionReason,
  };
}

function approvalProjectionToRequest(approval: ApprovalProjection): ApprovalRequest {
  return {
    approvalId: approval.approvalId,
    intentHash: approval.intentHash,
    intentSchemaVersion: approval.intentSchemaVersion,
    ...(approval.purpose ? { purpose: approval.purpose } : {}),
    status: approval.status,
    requestedAt: approval.requestedAt,
    resolvedAt: approval.resolvedAt,
    summary: structuredClone(approval.summary) as ApprovalRequest["summary"],
    resolutionReason: approval.resolutionReason,
  };
}

function domainRecordErrorFromApproval(error: unknown): DomainRecordError {
  if (error instanceof ApprovalStateError) {
    return new DomainRecordError(error.message);
  }
  if (error instanceof Error) {
    return new DomainRecordError(error.message);
  }
  return new DomainRecordError("Invalid approval record");
}

export function cloneThreadState(state: ThreadState): ThreadState {
  const cloned = structuredClone(state) as ThreadState;
  return {
    ...cloned,
    samplingSteps: cloned.samplingSteps.map((step) => ({
      ...step,
      snapshot: parseStoredStepSnapshot(step.snapshot),
    })),
  };
}

/** Pure replay entry point: it never mutates input records and returns a detached state snapshot. */
export function replayThread(records: readonly ThreadRecord[]): ThreadState {
  if (records.length === 0) {
    throw new DomainRecordError("Cannot replay an empty Thread history");
  }
  const reducer = new ThreadRecordReducer();
  for (const record of records) {
    reducer.apply(record);
  }
  reducer.assertValid();
  return reducer.state();
}

function projectModelItem(item: ModelItemRecordData, recordSequence: number): ModelItem {
  switch (item.itemType) {
    case "user_message": {
      let images;
      try { images = parseUserImages(item.images, item.threadId); }
      catch { throw new DomainRecordError("Invalid user image input"); }
      return {
        type: item.itemType,
        id: item.itemId,
        threadId: item.threadId,
        turnId: item.turnId,
        appendedRecordSequence: recordSequence,
        text: item.text,
        ...(images.length > 0 ? { images } : {}),
      };
    }
    case "assistant_message":
    case "reasoning_summary":
      return {
        type: item.itemType,
        id: item.itemId,
        threadId: item.threadId,
        turnId: item.turnId,
        stepId: item.stepId,
        appendedRecordSequence: recordSequence,
        text: item.text,
      };
    case "tool_call":
      return {
        type: item.itemType,
        id: item.itemId,
        threadId: item.threadId,
        turnId: item.turnId,
        stepId: item.stepId,
        appendedRecordSequence: recordSequence,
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
        type: item.itemType,
        id: item.itemId,
        threadId: item.threadId,
        turnId: item.turnId,
        stepId: item.stepId,
        appendedRecordSequence: recordSequence,
        callId: item.callId,
        callIndex: item.callIndex,
        status: item.status,
        output: structuredClone(item.output),
        outputHash: item.outputHash,
      };
    case "provider_opaque_state":
      return {
        type: item.itemType,
        id: item.itemId,
        threadId: item.threadId,
        turnId: item.turnId,
        stepId: item.stepId,
        appendedRecordSequence: recordSequence,
        providerItemId: item.providerItemId,
        provider: item.provider,
        compatibilityKey: item.compatibilityKey,
        payloadVersion: item.payloadVersion,
        payload: structuredClone(item.payload),
      };
  }
}

function projectAgentItem(item: AgentItemRecordData, recordSequence: number): AgentItem {
  return {
    type: item.itemType,
    id: item.itemId,
    threadId: item.threadId,
    turnId: item.turnId,
    sourceModelItemId: item.sourceModelItemId,
    appendedRecordSequence: recordSequence,
    text: item.text,
  };
}

function agentItemMatchesSource(source: ModelItem, item: AgentItem): boolean {
  const typeMatches =
    (source.type === "user_message" && item.type === "userMessage") ||
    (source.type === "assistant_message" && item.type === "agentMessage") ||
    (source.type === "reasoning_summary" && item.type === "reasoningSummary");
  return typeMatches && source.text === item.text;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function assertFailure(failure: { readonly code: string; readonly message: string }): void {
  if (failure.code.length === 0 || failure.message.length === 0) {
    throw new DomainRecordError("DomainFailure code and message must not be empty");
  }
}

function assertNonNegativeSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DomainRecordError(`${name} must be a non-negative safe integer`);
  }
}
