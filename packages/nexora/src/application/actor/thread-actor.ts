import { isDeepStrictEqual } from "node:util";

import type { CommandEnvelope } from "../../domain/envelopes.js";
import {
  commandId,
  commandRef,
  DomainRecordError,
  recordId,
  type CommandId,
  type CompactionSummary,
  type CorrelationId,
  type DomainFailure,
  type ModelItem,
  type ModelItemId,
  type RecordId,
  type SamplingStepId,
  type SamplingStepUsage,
  type ThreadId,
  type ThreadState,
  type TurnId,
  type TurnInterruptionReason,
} from "../../domain/model.js";
import { deepFreeze } from "../../domain/json-value.js";
import {
  COMPACTION_SUMMARY_FRAGMENT_PRIORITY,
  compactionSummaryFragmentKey,
  createCompactionCheckpoint,
} from "../../domain/compaction.js";
import { ThreadRecordReducer } from "../../domain/reducer.js";
import type { ThreadRecord } from "../../domain/records.js";
import { assertStepSnapshotLimitsFitStorage } from "../../domain/step-snapshot.js";
import type { StepSnapshotLimits, ValidatedStepSnapshot } from "../../domain/step-snapshot.js";
import type { Clock } from "../../ports/clock.js";
import type { IdSource } from "../../ports/id-source.js";
import type { ThreadJournal } from "../../ports/thread-journal.js";
import type { TokenEstimator } from "../../ports/token-estimator.js";
import { imageInputsFitBudget, type ImageInputBudget } from "../../domain/image-input.js";
import { BoundedMailbox, MAILBOX_CLOSED } from "./bounded-mailbox.js";
import { CancellationScope } from "./cancellation-scope.js";
import {
  captureStepSnapshot,
  StepSnapshotCaptureError,
  type StepSnapshotMaterial,
  type StepSnapshotMaterialSource,
  type StepSnapshotMaterialSourceRequest,
} from "./step-snapshot-capture.js";
import {
  isThreadActorInternalCommand,
  threadCommandToRecordPayload,
  threadCommandTurnId,
  type ThreadCommand,
  type ThreadCommandSubmission,
} from "./thread-command.js";
import {
  ContextBudgetError,
  assertContextBudgetPolicy,
  decideContextBudget,
  resolveContextItemCompactionThreshold,
  type ThreadContextBudgetPolicy,
} from "../agent/context-budget.js";
import { planContextCompaction } from "../agent/context-compaction.js";
import {
  buildSummaryTexts,
  createCompactionSummary,
  defaultContextSummaryLimits,
  sanitizeSummaryText,
  type ContextSummarizer,
} from "../agent/context-summarizer.js";
import type { ThreadProjectionSync } from "../projection/thread-projection-sync.js";
import { planUncertainToolRecovery } from "./uncertain-tool-recovery.js";
import type { TurnTaskOutcome, TurnTaskRunner } from "./turn-task.js";

export type ThreadActorRuntimeState = "loading" | "idle" | "running" | "stopped" | "faulted";

export interface CommittedCommandResult {
  readonly status: "committed";
  readonly commandId: CommandId;
  readonly recordId: RecordId;
  readonly recordSequence: number;
  readonly activitySequence: number | null;
}

export interface ThreadInterruptRequest {
  readonly commandId: CommandId;
  readonly turnId: TurnId;
  readonly reason: TurnInterruptionReason;
  readonly correlationId: CorrelationId;
}

export interface ThreadActorOptions {
  readonly threadId: ThreadId;
  readonly mailboxCapacity: number;
  readonly completedResultCapacity: number;
  readonly journal: ThreadJournal;
  readonly clock: Clock;
  readonly recordIds: IdSource;
  readonly internalCommandIds: IdSource;
  readonly stepSnapshotMaterialSource: StepSnapshotMaterialSource;
  readonly stepSnapshotLimits: StepSnapshotLimits;
  readonly maxPendingSteerItems: number;
  readonly maxPendingSteerBytes: number;
  readonly maxSteerItemBytes: number;
  /** Keeps the optional projection store aligned with barrier-confirmed records. */
  readonly projectionSync?: ThreadProjectionSync;
  /** Enables automatic pre-turn compaction when the context window is exceeded. */
  readonly contextBudget?: ThreadContextBudgetPolicy;
  readonly imageInputBudget?: { readonly limits: ImageInputBudget; readonly estimator: TokenEstimator };
  /** Optional summarizer; without it a summarized policy falls back to head-drop. */
  readonly contextSummarizer?: ContextSummarizer;
  /** Observes every durably committed record; observer failures never affect the commit. */
  readonly onRecordCommitted?: (record: ThreadRecord) => void;
}

export class ThreadActorLoadingError extends Error {
  constructor() {
    super("ThreadActor is still loading");
    this.name = "ThreadActorLoadingError";
  }
}

export class ThreadActorStoppedError extends Error {
  constructor() {
    super("ThreadActor is stopped");
    this.name = "ThreadActorStoppedError";
  }
}

export class ThreadActorFaultedError extends Error {
  constructor(cause: unknown) {
    super("ThreadActor is faulted", { cause });
    this.name = "ThreadActorFaultedError";
  }
}

export class ThreadActorMailboxFullError extends Error {
  constructor() {
    super("ThreadActor mailbox is full");
    this.name = "ThreadActorMailboxFullError";
  }
}

export class ThreadActorBusyError extends Error {
  constructor() {
    super("ThreadActor has an uncommitted command");
    this.name = "ThreadActorBusyError";
  }
}

export class ThreadActorInternalCommandError extends DomainRecordError {
  constructor(commandType: string) {
    super(`ThreadActor command is internal-only: ${commandType}`);
    this.name = "ThreadActorInternalCommandError";
  }
}

export class CommandIdCollisionError extends Error {
  constructor(id: CommandId) {
    super(`Command ID was reused with a different submission: ${id}`);
    this.name = "CommandIdCollisionError";
  }
}

interface QueuedCommand {
  readonly kind: "command";
  readonly source: "external" | "internal" | "task";
  readonly taskToken?: number;
  readonly submission: ThreadCommandSubmission;
  readonly resolve: (result: CommittedCommandResult) => void;
  readonly reject: (reason: unknown) => void;
}

interface StartTurnTaskMessage {
  readonly kind: "startTurnTask";
  readonly turnId: TurnId;
  readonly correlationId: CorrelationId;
  readonly runner: TurnTaskRunner;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
}

interface InterruptTurnMessage {
  readonly kind: "interruptTurn";
  readonly request: ThreadInterruptRequest;
}

interface CaptureSamplingStepMessage {
  readonly kind: "captureSamplingStep";
  readonly token: number;
  readonly turnId: TurnId;
  readonly stepId: SamplingStepId;
  readonly ordinal: number;
  readonly correlationId: CorrelationId;
  readonly resolve: (snapshot: ValidatedStepSnapshot) => void;
  readonly reject: (reason: unknown) => void;
}

interface FinishSamplingStepMessage {
  readonly kind: "finishSamplingStep";
  readonly token: number;
  readonly turnId: TurnId;
  readonly stepId: SamplingStepId;
  readonly correlationId: CorrelationId;
  readonly failure: DomainFailure | null;
  readonly usage: SamplingStepUsage | null;
  readonly requestId: string | null;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
}

interface TurnTaskCompletionMessage {
  readonly kind: "turnTaskCompletion";
  readonly token: number;
  readonly turnId: TurnId;
  readonly correlationId: CorrelationId;
  readonly outcome: TurnTaskOutcome;
}

type ActorMessage =
  | QueuedCommand
  | StartTurnTaskMessage
  | InterruptTurnMessage
  | CaptureSamplingStepMessage
  | FinishSamplingStepMessage
  | TurnTaskCompletionMessage;

interface ActiveTurnTask {
  readonly token: number;
  readonly turnId: TurnId;
  readonly correlationId: CorrelationId;
  readonly scope: CancellationScope;
  readonly settled: Promise<void>;
  readonly resolveSettled: () => void;
  interruptRequest: PendingInterrupt | null;
  interruptionReason: TurnInterruptionReason | null;
}

interface PendingInterrupt {
  readonly request: ThreadInterruptRequest;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
}

interface PendingCommand {
  readonly submission: ThreadCommandSubmission;
  readonly promise: Promise<CommittedCommandResult>;
  readonly reject: (reason: unknown) => void;
}

interface CompletedCommand {
  readonly submission: ThreadCommandSubmission;
  readonly result: CommittedCommandResult;
}

function isTurnTerminalCommand(command: ThreadCommand): boolean {
  return (
    command.type === "turn.complete" ||
    command.type === "turn.fail" ||
    command.type === "turn.interrupt" ||
    command.type === "turn.markRecoverable"
  );
}

function isSameCommand(
  left: ThreadCommandSubmission,
  right: ThreadCommandSubmission,
): boolean {
  return (
    left.commandId === right.commandId &&
    left.correlationId === right.correlationId &&
    isDeepStrictEqual(left.command, right.command)
  );
}

function isSameInterruptCommand(
  request: ThreadInterruptRequest,
  submission: ThreadCommandSubmission,
): boolean {
  if (request.commandId !== submission.commandId || request.correlationId !== submission.correlationId) {
    return false;
  }
  const command = submission.command;
  return (
    (command.type === "turn.interrupt" &&
      command.turnId === request.turnId &&
      command.reason === request.reason) ||
    (command.type === "turn.markRecoverable" &&
      command.turnId === request.turnId &&
      command.interruptionReason === request.reason)
  );
}

function awaitWithAbort<T>(value: T | PromiseLike<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(value).then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function isModelSwitch(state: ThreadState, material: StepSnapshotMaterial): boolean {
  const previous = state.samplingSteps.at(-1)?.snapshot.model;
  if (!previous) {
    return false;
  }
  return previous.provider !== material.model.provider || previous.model !== material.model.model;
}

export class ThreadActor {
  readonly #threadId: ThreadId;
  readonly #journal: ThreadJournal;
  readonly #clock: Clock;
  readonly #recordIds: IdSource;
  readonly #internalCommandIds: IdSource;
  readonly #stepSnapshotMaterialSource: StepSnapshotMaterialSource;
  readonly #stepSnapshotLimits: StepSnapshotLimits;
  readonly #mailbox: BoundedMailbox<ActorMessage>;
  readonly #completedResultCapacity: number;
  readonly #maxPendingSteerItems: number;
  readonly #maxPendingSteerBytes: number;
  readonly #maxSteerItemBytes: number;
  readonly #projectionSync: ThreadProjectionSync | null;
  readonly #contextBudget: ThreadContextBudgetPolicy | null;
  readonly #imageInputBudget: ThreadActorOptions["imageInputBudget"];
  readonly #contextSummarizer: ContextSummarizer | null;
  readonly #onRecordCommitted: ((record: ThreadRecord) => void) | null;
  readonly #pendingCommands = new Map<CommandId, PendingCommand>();
  readonly #completedCommands = new Map<CommandId, CompletedCommand>();
  readonly #operationAbort = new AbortController();
  readonly #ownedResources = new Set<Promise<unknown>>();
  #reducer: ThreadRecordReducer | null = null;
  #runtimeState: ThreadActorRuntimeState = "loading";
  #faultCause: unknown;
  #faultError: ThreadActorFaultedError | null = null;
  #lastRecordSequence = 0;
  #lastActivitySequence = 0;
  #commitInProgress = false;
  #currentCommand: QueuedCommand | null = null;
  #activeTurnTask: ActiveTurnTask | null = null;
  #pendingInterrupt: PendingInterrupt | null = null;
  #nextTurnTaskToken = 1;
  #startPromise: Promise<void> | null = null;
  #loopPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #stopping = false;
  #projectionFailure: Error | null = null;

  constructor(options: ThreadActorOptions) {
    const capacities = [
      [options.completedResultCapacity, "completed result capacity"],
      [options.maxPendingSteerItems, "max pending steer items"],
      [options.maxPendingSteerBytes, "max pending steer bytes"],
      [options.maxSteerItemBytes, "max steer item bytes"],
    ] as const;
    for (const [value, name] of capacities) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive safe integer`);
      }
    }
    assertStepSnapshotLimitsFitStorage(options.stepSnapshotLimits);
    if (
      options.maxPendingSteerItems > options.stepSnapshotLimits.maxContextItems ||
      options.maxPendingSteerItems > options.stepSnapshotLimits.jsonValue.maxArrayItems
    ) {
      throw new RangeError(
        "maxPendingSteerItems must fit the StepSnapshot context and JSON array limits",
      );
    }
    this.#threadId = options.threadId;
    this.#journal = options.journal;
    this.#clock = options.clock;
    this.#recordIds = options.recordIds;
    this.#internalCommandIds = options.internalCommandIds;
    this.#stepSnapshotMaterialSource = options.stepSnapshotMaterialSource;
    this.#stepSnapshotLimits = deepFreeze(
      structuredClone(options.stepSnapshotLimits) as StepSnapshotLimits,
    );
    this.#mailbox = new BoundedMailbox(options.mailboxCapacity);
    this.#completedResultCapacity = options.completedResultCapacity;
    this.#maxPendingSteerItems = options.maxPendingSteerItems;
    this.#maxPendingSteerBytes = options.maxPendingSteerBytes;
    this.#maxSteerItemBytes = options.maxSteerItemBytes;
    this.#projectionSync = options.projectionSync ?? null;
    this.#contextBudget = options.contextBudget ?? null;
    this.#imageInputBudget = options.imageInputBudget;
    this.#contextSummarizer = options.contextSummarizer ?? null;
    this.#onRecordCommitted = options.onRecordCommitted ?? null;
    if (this.#contextBudget) {
      assertContextBudgetPolicy(this.#contextBudget);
    }
  }

  get runtimeState(): ThreadActorRuntimeState {
    return this.#runtimeState;
  }

  get faultCause(): unknown {
    return this.#faultCause;
  }

  get mailboxSize(): number {
    return this.#mailbox.size;
  }

  /** Last best-effort projection failure; the journal remains the source of truth. */
  get projectionFailure(): Error | null {
    return this.#projectionFailure;
  }

  state(): ThreadState | null {
    if (this.#commitInProgress) {
      throw new ThreadActorBusyError();
    }
    return this.#reducer?.state() ?? null;
  }

  start(): Promise<void> {
    if (this.#runtimeState === "stopped") {
      return Promise.reject(new ThreadActorStoppedError());
    }
    if (this.#runtimeState === "faulted") {
      return Promise.reject(this.#faultError ?? new ThreadActorFaultedError(this.#faultCause));
    }
    if (this.#startPromise) {
      return this.#startPromise;
    }
    this.#startPromise = this.#loadAndStartLoop();
    return this.#startPromise;
  }

  submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult> {
    if (isThreadActorInternalCommand(submission.command)) {
      return Promise.reject(new ThreadActorInternalCommandError(submission.command.type));
    }
    const ownedSubmission = structuredClone(submission) as ThreadCommandSubmission;
    if (this.#pendingInterrupt?.request.commandId === ownedSubmission.commandId) {
      return Promise.reject(new CommandIdCollisionError(ownedSubmission.commandId));
    }
    const pending = this.#pendingCommands.get(ownedSubmission.commandId);
    if (pending) {
      return this.#reusePending(ownedSubmission, pending);
    }
    const completed = this.#completedCommands.get(ownedSubmission.commandId);
    if (completed) {
      return this.#reuseCompleted(ownedSubmission, completed);
    }
    if (this.#runtimeState === "loading") {
      return Promise.reject(new ThreadActorLoadingError());
    }
    if (this.#runtimeState === "faulted") {
      return Promise.reject(this.#faultError ?? new ThreadActorFaultedError(this.#faultCause));
    }
    if (this.#runtimeState === "stopped" || this.#stopping) {
      return Promise.reject(new ThreadActorStoppedError());
    }

    let resolveCommand!: (result: CommittedCommandResult) => void;
    let rejectCommand!: (reason: unknown) => void;
    const promise = new Promise<CommittedCommandResult>((resolve, reject) => {
      resolveCommand = resolve;
      rejectCommand = reject;
    });
    const queued: QueuedCommand = {
      kind: "command",
      source: "external",
      submission: ownedSubmission,
      resolve: resolveCommand,
      reject: rejectCommand,
    };
    const offerResult = this.#mailbox.offer(queued);
    if (offerResult === "full") {
      rejectCommand(new ThreadActorMailboxFullError());
      return promise;
    }
    if (offerResult === "closed") {
      rejectCommand(new ThreadActorStoppedError());
      return promise;
    }

    this.#pendingCommands.set(ownedSubmission.commandId, {
      submission: ownedSubmission,
      promise,
      reject: rejectCommand,
    });
    return promise;
  }

  startTurnTask(
    turnId: TurnId,
    correlationId: CorrelationId,
    runner: TurnTaskRunner,
  ): Promise<void> {
    if (this.#runtimeState === "loading") {
      return Promise.reject(new ThreadActorLoadingError());
    }
    if (this.#runtimeState === "faulted") {
      return Promise.reject(this.#faultError ?? new ThreadActorFaultedError(this.#faultCause));
    }
    if (this.#runtimeState === "stopped" || this.#stopping) {
      return Promise.reject(new ThreadActorStoppedError());
    }
    let resolveTask!: () => void;
    let rejectTask!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });
    const result = this.#mailbox.offer({
      kind: "startTurnTask",
      turnId,
      correlationId,
      runner,
      resolve: resolveTask,
      reject: rejectTask,
    });
    if (result === "full") {
      rejectTask(new ThreadActorMailboxFullError());
    } else if (result === "closed") {
      rejectTask(new ThreadActorStoppedError());
    }
    return promise;
  }

  interruptTurn(request: ThreadInterruptRequest): Promise<void> {
    const ownedRequest = structuredClone(request) as ThreadInterruptRequest;
    if (this.#pendingInterrupt) {
      return isDeepStrictEqual(ownedRequest, this.#pendingInterrupt.request)
        ? this.#pendingInterrupt.promise
        : Promise.reject(new CommandIdCollisionError(ownedRequest.commandId));
    }
    if (this.#pendingCommands.has(ownedRequest.commandId)) {
      return Promise.reject(new CommandIdCollisionError(ownedRequest.commandId));
    }
    const completed = this.#completedCommands.get(ownedRequest.commandId);
    if (completed) {
      return isSameInterruptCommand(ownedRequest, completed.submission)
        ? Promise.resolve()
        : Promise.reject(new CommandIdCollisionError(ownedRequest.commandId));
    }
    if (this.#runtimeState === "loading") {
      return Promise.reject(new ThreadActorLoadingError());
    }
    if (this.#runtimeState === "faulted") {
      return Promise.reject(this.#faultError ?? new ThreadActorFaultedError(this.#faultCause));
    }
    if (this.#runtimeState === "stopped" || this.#stopping) {
      return Promise.reject(new ThreadActorStoppedError());
    }
    let resolveInterrupt!: () => void;
    let rejectInterrupt!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveInterrupt = resolve;
      rejectInterrupt = reject;
    });
    const pending: PendingInterrupt = {
      request: ownedRequest,
      promise,
      resolve: resolveInterrupt,
      reject: rejectInterrupt,
    };
    const result = this.#mailbox.offer({ kind: "interruptTurn", request: ownedRequest });
    if (result === "full") {
      rejectInterrupt(new ThreadActorMailboxFullError());
      return promise;
    }
    if (result === "closed") {
      rejectInterrupt(new ThreadActorStoppedError());
      return promise;
    }
    this.#pendingInterrupt = pending;
    return promise;
  }

  waitForTurnTask(): Promise<void> {
    return this.#activeTurnTask?.settled ?? Promise.resolve();
  }

  stop(): Promise<void> {
    if (!this.#stopPromise) {
      this.#stopPromise = this.#stop();
    }
    return this.#stopPromise;
  }

  abort(cause: unknown = new Error("ThreadActor aborted")): void {
    if (this.#runtimeState === "stopped" || this.#runtimeState === "faulted") {
      return;
    }
    this.#enterFault(cause);
  }

  async #loadAndStartLoop(): Promise<void> {
    try {
      const records = structuredClone(
        await awaitWithAbort(
          this.#journal.readAll(this.#operationAbort.signal),
          this.#operationAbort.signal,
        ),
      ) as ThreadRecord[];
      if (this.#runtimeState === "faulted") {
        throw this.#faultError;
      }
      const reducer = records.length === 0 ? null : this.#buildReducer(records);
      const state = reducer?.state() ?? null;
      if (state && state.thread.id !== this.#threadId) {
        throw new Error("Thread journal does not belong to this ThreadActor");
      }
      this.#reducer = reducer;
      this.#lastRecordSequence = state?.thread.lastRecordSequence ?? 0;
      this.#lastActivitySequence = this.#lastRecordSequence;
      await this.#syncProjection();
      await this.#recoverUncertainToolExecutions();
      this.#refreshAvailableRuntimeState();
      this.#loopPromise = this.#runLoop();
    } catch (error) {
      const fault = this.#enterFault(error);
      throw fault;
    }
  }

  async #recoverUncertainToolExecutions(): Promise<void> {
    const state = this.#reducer?.state();
    if (!state) {
      return;
    }
    const plan = planUncertainToolRecovery(state);
    for (const output of plan.outputs) {
      await this.#commitInternalCommand(output.command, output.correlationId, output.commandId);
    }
    for (const turn of plan.turns) {
      await this.#commitInternalCommand(turn.command, turn.correlationId, turn.commandId);
    }
  }

  async #runLoop(): Promise<void> {
    while (true) {
      let queued: ActorMessage | typeof MAILBOX_CLOSED;
      try {
        queued = await this.#mailbox.take();
      } catch (error) {
        if (this.#runtimeState !== "faulted") {
          this.#enterFault(error);
        }
        return;
      }
      if (queued === MAILBOX_CLOSED) {
        if (this.#runtimeState !== "faulted") {
          this.#runtimeState = "stopped";
        }
        return;
      }
      switch (queued.kind) {
        case "command":
          this.#currentCommand = queued;
          await this.#processCommand(queued);
          if (this.#currentCommand === queued) {
            this.#currentCommand = null;
          }
          break;
        case "startTurnTask":
          this.#handleStartTurnTask(queued);
          break;
        case "interruptTurn":
          await this.#handleInterruptTurn(queued);
          break;
        case "captureSamplingStep":
          await this.#handleCaptureSamplingStep(queued);
          break;
        case "finishSamplingStep":
          await this.#handleFinishSamplingStep(queued);
          break;
        case "turnTaskCompletion":
          await this.#handleTurnTaskCompletion(queued);
          break;
      }
      if (this.#runtimeState === "faulted") {
        return;
      }
    }
  }

  #handleStartTurnTask(message: StartTurnTaskMessage): void {
    if (this.#stopping) {
      message.reject(new ThreadActorStoppedError());
      return;
    }
    if (this.#ownedResources.size > 0) {
      message.reject(new DomainRecordError("Previous Turn task resources have not settled"));
      return;
    }
    if (this.#activeTurnTask) {
      message.reject(new DomainRecordError("ThreadActor already supervises a Turn task"));
      return;
    }
    const state = this.#reducer?.state();
    if (!state || state.thread.activeTurnId !== message.turnId) {
      message.reject(new DomainRecordError(`Turn is not active: ${message.turnId}`));
      return;
    }

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const task: ActiveTurnTask = {
      token: this.#nextTurnTaskToken,
      turnId: message.turnId,
      correlationId: message.correlationId,
      scope: new CancellationScope(this.#operationAbort.signal),
      settled,
      resolveSettled,
      interruptRequest: null,
      interruptionReason: null,
    };
    this.#nextTurnTaskToken += 1;
    this.#activeTurnTask = task;
    this.#refreshAvailableRuntimeState();
    message.resolve();
    void this.#runTurnTask(task, message.runner);
  }

  async #runTurnTask(task: ActiveTurnTask, runner: TurnTaskRunner): Promise<void> {
    let outcome: TurnTaskOutcome;
    try {
      outcome = await runner.run({
        turnId: task.turnId,
        signal: task.scope.signal,
        commandSink: { submit: (submission) => this.#submitTaskCommand(task, submission) },
        ownResource: (resource) => {
          if (this.#activeTurnTask !== task) throw new DomainRecordError("Resource belongs to a stale Turn task");
          this.#ownedResources.add(resource);
          void resource.then(() => this.#ownedResources.delete(resource), () => this.#ownedResources.delete(resource));
        },
        startSamplingStep: (stepId, ordinal) =>
          this.#captureSamplingStep(task, stepId, ordinal),
        completeSamplingStep: (stepId, usage, requestId) =>
          this.#finishSamplingStep(task, stepId, null, usage, requestId),
        failSamplingStep: (stepId, failure) =>
          this.#finishSamplingStep(task, stepId, failure, null, null),
      });
    } catch (error) {
      outcome = task.scope.signal.aborted
        ? { type: "cancelled" }
        : {
            type: "failed",
            failure: {
              code: "turn_task_failed",
              message: error instanceof Error ? error.message : String(error),
            },
          };
    }
    try {
      const result = await this.#mailbox.put(
        {
          kind: "turnTaskCompletion",
          token: task.token,
          turnId: task.turnId,
          correlationId: task.correlationId,
          outcome,
        },
        this.#operationAbort.signal,
      );
      if (result === "closed" && this.#runtimeState !== "faulted") {
        this.#enterFault(new Error("Turn task completion could not be delivered"));
      }
    } catch (error) {
      if (this.#runtimeState !== "faulted") {
        this.#enterFault(error);
      }
    }
  }

  async #submitTaskCommand(task: ActiveTurnTask, submission: ThreadCommandSubmission): Promise<CommittedCommandResult> {
    if (this.#runtimeState === "faulted") throw this.#faultError ?? new ThreadActorFaultedError(this.#faultCause);
    this.#assertTaskCommand(task.token, submission.command);
    const ownedSubmission = structuredClone(submission) as ThreadCommandSubmission;
    const pending = this.#pendingCommands.get(ownedSubmission.commandId);
    if (pending) return this.#reusePending(ownedSubmission, pending);
    const completed = this.#completedCommands.get(ownedSubmission.commandId);
    if (completed) return this.#reuseCompleted(ownedSubmission, completed);
    if (this.#pendingInterrupt?.request.commandId === ownedSubmission.commandId) throw new CommandIdCollisionError(ownedSubmission.commandId);
    let resolveCommand!: (result: CommittedCommandResult) => void;
    let rejectCommand!: (reason: unknown) => void;
    const promise = new Promise<CommittedCommandResult>((resolve, reject) => { resolveCommand = resolve; rejectCommand = reject; });
    // Backpressure and durability are identical to other mailbox commands; cancellation
    // does not cancel the terminal-only sink that owns accepted-call cleanup.
    this.#pendingCommands.set(ownedSubmission.commandId, { submission: ownedSubmission, promise, reject: rejectCommand });
    try {
      const result = await this.#mailbox.put({ kind: "command", source: "task", taskToken: task.token, submission: ownedSubmission, resolve: resolveCommand, reject: rejectCommand }, this.#operationAbort.signal);
      if (result === "closed") throw new ThreadActorStoppedError();
    } catch (error) {
      this.#pendingCommands.delete(ownedSubmission.commandId);
      rejectCommand(error);
    }
    return promise;
  }

  #assertTaskCommand(token: number, command: ThreadCommand): void {
    const task = this.#activeTurnTask;
    if (!task || task.token !== token) throw new DomainRecordError("Command belongs to a stale Turn task");
    if (threadCommandTurnId(command) !== task.turnId && command.type !== "artifact.reference") {
      throw new DomainRecordError("Turn task command belongs to another Turn");
    }
    const allowed = command.type === "modelItem.append" || command.type === "agentItem.append" || command.type === "turn.changePhase"
      || command.type === "toolExecution.start" || command.type === "approval.request" || command.type === "approval.resolve" || command.type === "artifact.reference";
    if (!allowed) throw new ThreadActorInternalCommandError(command.type);
    if (this.#stopping || task.scope.signal.aborted) {
      const terminal = (command.type === "modelItem.append" && command.item.itemType === "tool_output")
        || (command.type === "approval.resolve" && command.status === "cancelled")
        || (command.type === "turn.changePhase" && command.to === "executingTools");
      if (!terminal) throw new ThreadActorStoppedError();
    }
  }

  async #captureSamplingStep(
    task: ActiveTurnTask,
    stepId: SamplingStepId,
    ordinal: number,
  ): Promise<ValidatedStepSnapshot> {
    let resolveCapture!: (snapshot: ValidatedStepSnapshot) => void;
    let rejectCapture!: (reason: unknown) => void;
    const promise = new Promise<ValidatedStepSnapshot>((resolve, reject) => {
      resolveCapture = resolve;
      rejectCapture = reject;
    });
    const result = await this.#mailbox.put(
      {
        kind: "captureSamplingStep",
        token: task.token,
        turnId: task.turnId,
        stepId,
        ordinal,
        correlationId: task.correlationId,
        resolve: resolveCapture,
        reject: rejectCapture,
      },
      task.scope.signal,
    );
    if (result === "closed") {
      throw new ThreadActorStoppedError();
    }
    return promise;
  }

  async #handleCaptureSamplingStep(message: CaptureSamplingStepMessage): Promise<void> {
    const task = this.#activeTurnTask;
    if (!task || task.token !== message.token || task.turnId !== message.turnId) {
      message.reject(new DomainRecordError("SamplingStep capture belongs to a stale Turn task"));
      return;
    }
    if (this.#stopping || task.scope.signal.aborted) {
      message.reject(new ThreadActorStoppedError());
      return;
    }
    let request: StepSnapshotMaterialSourceRequest;
    try {
      const currentState = this.#reducer?.state();
      if (!currentState) {
        message.reject(new DomainRecordError("SamplingStep capture requires Thread state"));
        return;
      }
      const state = deepFreeze(currentState);
      request = deepFreeze({
        state,
        turnId: message.turnId,
        stepId: message.stepId,
        ordinal: message.ordinal,
        capturedAt: this.#clock.now().toISOString(),
      } satisfies StepSnapshotMaterialSourceRequest);
    } catch (error) {
      message.reject(this.#enterFault(error));
      return;
    }

    let material: StepSnapshotMaterial;
    try {
      material = this.#stepSnapshotMaterialSource(request);
    } catch (error) {
      message.reject(new StepSnapshotCaptureError(error));
      return;
    }

    try {
      ({ request, material } = await this.#applyContextBudget(request, material, message.correlationId));
    } catch (error) {
      message.reject(error);
      return;
    }

    let snapshot: ValidatedStepSnapshot;
    try {
      snapshot = captureStepSnapshot(request, material, this.#stepSnapshotLimits);
    } catch (error) {
      message.reject(error);
      return;
    }

    try {
      await this.#commitInternalCommand(
        {
          type: "samplingStep.start",
          turnId: message.turnId,
          stepId: message.stepId,
          ordinal: message.ordinal,
          consumedSteerItemIds: snapshot.context.consumedSteerItemIds,
          snapshot,
        },
        message.correlationId,
      );
      message.resolve(snapshot);
    } catch (error) {
      message.reject(error);
    }
  }

  async #applyContextBudget(
    request: StepSnapshotMaterialSourceRequest,
    material: StepSnapshotMaterial,
    correlationId: CorrelationId,
  ): Promise<{ request: StepSnapshotMaterialSourceRequest; material: StepSnapshotMaterial }> {
    const itemsById = new Map(request.state.modelItems.map((item) => [item.id, item]));
    const windowItems = [];
    for (const id of material.context.itemIds) {
      const item = itemsById.get(id);
      if (!item) {
        // Capture reports unknown item IDs itself; do not compact a phantom window.
        return { request, material };
      }
      windowItems.push(item);
    }
    const imageBudget = this.#imageInputBudget;
    const imageExceeded = imageBudget !== undefined && !imageInputsFitBudget(
      windowItems.flatMap((item) => item.type === "user_message" ? (item.images ?? []).map((image) => image.artifact.sizeBytes) : []),
      imageBudget.limits,
    );
    const policy: ThreadContextBudgetPolicy | null = this.#contextBudget ?? (imageExceeded && imageBudget ? {
      contextWindowTokens: Number.MAX_SAFE_INTEGER, estimator: imageBudget.estimator,
    } : null);
    if (!policy) return { request, material };
    const previousSummary = request.state.checkpoints.find((checkpoint) =>
      checkpoint.checkpointId === material.context.compactionCheckpointId)?.summary ?? null;
    // Standing fragments and tool specs ride along on every request and are
    // never compacted, so they are a fixed cost on both sides of a compaction.
    // The previous summary is counted separately through its own estimate.
    const previousSummaryKey = compactionSummaryFragmentKey(material.context.compactionCheckpointId ?? "");
    const priorFragments = material.context.fragments.filter((fragment) => fragment.key !== previousSummaryKey);
    const fixedTokens = policy.estimator.estimateFragments(priorFragments)
      + policy.estimator.estimateToolSpecs(material.tools.visibleSpecs);
    const estimatedBefore = policy.estimator.estimateItems(windowItems) + (previousSummary?.estimatedTokens ?? 0) + fixedTokens;
    const decision = decideContextBudget({ estimatedTokens: estimatedBefore, budget: policy });
    if (fixedTokens > decision.availableTokens) {
      // No amount of compaction can make this Step fit; refuse before writing a checkpoint.
      throw new ContextBudgetError("context_overhead_exceeded");
    }
    const withEstimate: StepSnapshotMaterial = {
      ...material,
      context: { ...material.context, estimatedTokens: estimatedBefore },
    };
    const modelSwitch = isModelSwitch(request.state, material);
    // A window of many tiny items can outgrow the snapshot's item cap while its
    // token estimate stays far below the compaction threshold. Compact on item
    // count too so the serialized sanity cap never hard-fails a normal Turn.
    const itemCompactionThreshold = resolveContextItemCompactionThreshold(
      this.#stepSnapshotLimits.maxContextItems,
    );
    const itemCountExceeded = windowItems.length > itemCompactionThreshold;
    const shouldCompact = imageExceeded || decision.outcome !== "ok" || (modelSwitch && policy.compactOnModelSwitch === true) || itemCountExceeded;
    if (!shouldCompact) {
      return { request, material: withEstimate };
    }
    const targetTokens = Math.min(
      policy.targetTokens ?? (imageExceeded && decision.outcome === "ok" ? estimatedBefore : Math.max(1, Math.floor(decision.availableTokens / 2))),
      Math.max(1, estimatedBefore),
    );
    const plan = planContextCompaction({
      items: windowItems,
      // The target covers the whole request; only the conversation part can shrink.
      targetTokens: Math.max(1, targetTokens - fixedTokens),
      estimator: policy.estimator,
      keepLatestItems: policy.keepLatestItems ?? 2,
      maxRetainedItems: itemCompactionThreshold,
      requiredItemIds: [
        ...request.state.pendingSteers.map(({ itemId }) => itemId),
        ...windowItems.filter((item) => item.type === "user_message" && item.turnId === request.turnId
          && (imageExceeded || (imageBudget && (item.images?.length ?? 0) > 0))).map((item) => item.id),
      ],
      ...(imageBudget ? { imageBudget: imageBudget.limits } : {}),
    });
    if (!plan) {
      if (decision.outcome === "exceeded") {
        throw new ContextBudgetError("context_window_exceeded");
      }
      return { request, material: withEstimate };
    }
    if (plan.estimatedTokens + fixedTokens > decision.availableTokens) {
      throw new ContextBudgetError("context_window_exceeded");
    }
    const summary = await this.#summarizeDroppedItems(policy, windowItems, plan, previousSummary);
    let estimatedAfter = plan.estimatedTokens + (summary?.estimatedTokens ?? 0) + fixedTokens;
    const summaryFits =
      summary === null ||
      (estimatedAfter <= decision.availableTokens &&
        estimatedAfter <= estimatedBefore &&
        Buffer.byteLength(summary.text, "utf8") <= this.#stepSnapshotLimits.maxFragmentBytes &&
        priorFragments.reduce((total, fragment) => total + Buffer.byteLength(fragment.content, "utf8"), 0) +
          Buffer.byteLength(summary.text, "utf8") <=
          this.#stepSnapshotLimits.maxTotalFragmentBytes);
    const effectiveSummary = summaryFits ? summary : null;
    if (!summaryFits) {
      estimatedAfter = plan.estimatedTokens + fixedTokens;
    }
    const turnStepCount = request.state.samplingSteps.filter((step) => step.turnId === request.turnId).length;
    const checkpoint = createCompactionCheckpoint({
      threadId: request.state.thread.id,
      previousCheckpointId: request.state.checkpoints.at(-1)?.checkpointId ?? null,
      reason: modelSwitch ? "model_switch" : "context_limit",
      phase: turnStepCount === 0 ? "pre_turn" : "mid_turn",
      sourceRecordSequence: request.state.thread.lastRecordSequence,
      retainedItemIds: plan.retainedItemIds,
      droppedItemIds: request.state.modelItems.filter((item) => !plan.retainedItemIds.includes(item.id)).map((item) => item.id),
      strategy: effectiveSummary ? "summarized" : "drop_oldest",
      summary: effectiveSummary,
      tokenAccounting: { estimatedTokensBefore: estimatedBefore, estimatedTokensAfter: estimatedAfter, targetTokens },
    });
    // The checkpoint must be durable before any snapshot may reference it.
    await this.#commitInternalCommand({ type: "context.compact", checkpoint }, correlationId);
    const compactedState = this.#reducer?.state();
    if (!compactedState) {
      throw new DomainRecordError("Context compaction requires Thread state");
    }
    const fragments = effectiveSummary
      ? [
          Object.freeze({
            key: compactionSummaryFragmentKey(checkpoint.checkpointId),
            role: "system" as const,
            priority: COMPACTION_SUMMARY_FRAGMENT_PRIORITY,
            content: effectiveSummary.text,
            contentHash: effectiveSummary.sha256,
          }),
          ...priorFragments,
        ]
      : priorFragments;
    return {
      request: deepFreeze({ ...request, state: deepFreeze(compactedState) }) as StepSnapshotMaterialSourceRequest,
      material: {
        ...withEstimate,
        context: {
          ...withEstimate.context,
          itemIds: plan.retainedItemIds,
          fragments,
          estimatedTokens: estimatedAfter,
          compactionCheckpointId: checkpoint.checkpointId,
        },
      },
    };
  }

  async #summarizeDroppedItems(
    policy: ThreadContextBudgetPolicy,
    windowItems: readonly ModelItem[],
    plan: { readonly droppedItemIds: readonly ModelItemId[] },
    previousSummary: CompactionSummary | null,
  ): Promise<CompactionSummary | null> {
    const summarizer = this.#contextSummarizer;
    if (policy.strategy !== "summarized" || !summarizer || plan.droppedItemIds.length === 0) {
      return previousSummary;
    }
    const limits = { ...defaultContextSummaryLimits, ...policy.summaryLimits };
    const dropped = new Set(plan.droppedItemIds);
    const texts = buildSummaryTexts(windowItems.filter((item) => dropped.has(item.id)), limits.maxInputBytes, previousSummary?.text);
    if (texts.length === 0) {
      return previousSummary;
    }
    try {
      const result = await summarizer.summarize({
        texts,
        maxOutputBytes: limits.maxOutputBytes,
        signal: this.#operationAbort.signal,
      });
      const text = sanitizeSummaryText(result.text, limits.maxOutputBytes);
      return text
        ? createCompactionSummary(text, policy.estimator.estimateText(text), [...new Set([
            ...(previousSummary?.sourceItemIds ?? []), ...plan.droppedItemIds,
          ])])
        : previousSummary;
    } catch {
      // Summarization is best-effort; keep the durable prior summary when it fits.
      return previousSummary;
    }
  }

  async #finishSamplingStep(
    task: ActiveTurnTask,
    stepId: SamplingStepId,
    failure: DomainFailure | null,
    usage: SamplingStepUsage | null,
    requestId: string | null,
  ): Promise<void> {
    let resolveFinish!: () => void;
    let rejectFinish!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFinish = resolve;
      rejectFinish = reject;
    });
    const result = await this.#mailbox.put(
      {
        kind: "finishSamplingStep",
        token: task.token,
        turnId: task.turnId,
        stepId,
        correlationId: task.correlationId,
        failure: failure ? { ...failure } : null,
        usage: usage ? { ...usage } : null,
        requestId,
        resolve: resolveFinish,
        reject: rejectFinish,
      },
      this.#operationAbort.signal,
    );
    if (result === "closed") {
      throw new ThreadActorStoppedError();
    }
    return promise;
  }

  async #handleFinishSamplingStep(message: FinishSamplingStepMessage): Promise<void> {
    const task = this.#activeTurnTask;
    if (!task || task.token !== message.token || task.turnId !== message.turnId) {
      message.reject(new DomainRecordError("SamplingStep completion belongs to a stale Turn task"));
      return;
    }
    const command: ThreadCommand = message.failure
      ? {
          type: "samplingStep.fail",
          turnId: message.turnId,
          stepId: message.stepId,
          failure: message.failure,
        }
      : {
          type: "samplingStep.complete",
          turnId: message.turnId,
          stepId: message.stepId,
          usage: message.usage,
          requestId: message.requestId,
        };
    try {
      await this.#commitInternalCommand(command, message.correlationId);
      message.resolve();
    } catch (error) {
      message.reject(error);
    }
  }

  async #handleInterruptTurn(message: InterruptTurnMessage): Promise<void> {
    const pending = this.#pendingInterrupt;
    if (!pending || !isDeepStrictEqual(pending.request, message.request)) {
      return;
    }
    let existing: ThreadRecord | null;
    try {
      existing = await awaitWithAbort(
        this.#journal.findByCommandId(message.request.commandId, this.#operationAbort.signal),
        this.#operationAbort.signal,
      );
    } catch (error) {
      this.#enterFault(error);
      return;
    }
    if (existing) {
      const payload = existing.payload;
      const matches =
        existing.threadId === this.#threadId &&
        existing.correlationId === message.request.correlationId &&
        ((payload.type === "turn.interrupted" &&
          payload.turnId === message.request.turnId &&
          payload.reason === message.request.reason) ||
          (payload.type === "turn.recoverable" &&
            payload.turnId === message.request.turnId &&
            payload.interruptionReason === message.request.reason));
      this.#pendingInterrupt = null;
      if (matches) {
        pending.resolve();
      } else {
        pending.reject(new CommandIdCollisionError(message.request.commandId));
      }
      return;
    }

    const state = this.#reducer?.state();
    if (!state || state.thread.activeTurnId !== message.request.turnId) {
      this.#pendingInterrupt = null;
      pending.reject(new DomainRecordError(`Turn is not active: ${message.request.turnId}`));
      return;
    }
    const task = this.#activeTurnTask;
    if (task && task.turnId === message.request.turnId) {
      task.interruptRequest = pending;
      task.interruptionReason = message.request.reason;
      task.scope.abort(new Error(`Turn interrupted: ${message.request.reason}`));
      return;
    }

    try {
      await this.#commitInternalCommand(
        {
          type: "turn.interrupt",
          turnId: message.request.turnId,
          reason: message.request.reason,
        },
        message.request.correlationId,
        message.request.commandId,
      );
      this.#pendingInterrupt = null;
      pending.resolve();
    } catch (error) {
      this.#pendingInterrupt = null;
      pending.reject(error);
    }
  }

  async #handleTurnTaskCompletion(message: TurnTaskCompletionMessage): Promise<void> {
    const task = this.#activeTurnTask;
    if (!task || task.token !== message.token || task.turnId !== message.turnId) {
      return;
    }
    const command: ThreadCommand = (() => {
      switch (message.outcome.type) {
        case "completed":
          return { type: "turn.complete", turnId: message.turnId };
        case "failed":
          return { type: "turn.fail", turnId: message.turnId, failure: message.outcome.failure };
        case "cancelled":
          return {
            type: "turn.interrupt",
            turnId: message.turnId,
            reason: task.interruptionReason ?? "user",
          };
        case "uncertain":
          return {
            type: "turn.markRecoverable",
            turnId: message.turnId,
            failure: message.outcome.failure,
            interruptionReason: task.interruptionReason,
          };
      }
    })();

    const interrupt = task.interruptRequest;
    const interruptDeterminedOutcome =
      interrupt && (message.outcome.type === "cancelled" || message.outcome.type === "uncertain");
    try {
      await this.#commitInternalCommand(
        command,
        interruptDeterminedOutcome ? interrupt.request.correlationId : message.correlationId,
        interruptDeterminedOutcome ? interrupt.request.commandId : undefined,
      );
      if (interrupt) {
        if (interruptDeterminedOutcome) {
          interrupt.resolve();
        } else {
          interrupt.reject(
            new DomainRecordError(
              `Turn reached ${message.outcome.type} before interrupt took effect`,
            ),
          );
        }
      }
      task.resolveSettled();
    } catch (error) {
      interrupt?.reject(error);
      task.resolveSettled();
      const deferredForSteer =
        message.outcome.type === "completed" &&
        error instanceof DomainRecordError &&
        error.message === "Turn cannot complete with pending steer input";
      if (!deferredForSteer && this.#runtimeState !== "faulted") {
        this.#enterFault(error);
      }
    } finally {
      if (this.#pendingInterrupt === interrupt) {
        this.#pendingInterrupt = null;
      }
      task.scope.dispose();
      if (this.#activeTurnTask === task) {
        this.#activeTurnTask = null;
      }
      if (this.#runtimeState !== "faulted") {
        this.#refreshAvailableRuntimeState();
      }
    }
  }

  async #commitInternalCommand(
    command: ThreadCommand,
    correlationId: CorrelationId,
    requestedCommandId?: CommandId,
  ): Promise<CommittedCommandResult> {
    const submission: ThreadCommandSubmission = {
      commandId: requestedCommandId ?? commandId(this.#internalCommandIds.next()),
      causationId: null,
      correlationId,
      command,
    };
    let resolveCommand!: (result: CommittedCommandResult) => void;
    let rejectCommand!: (reason: unknown) => void;
    const promise = new Promise<CommittedCommandResult>((resolve, reject) => {
      resolveCommand = resolve;
      rejectCommand = reject;
    });
    const queued: QueuedCommand = {
      kind: "command",
      source: "internal",
      submission,
      resolve: resolveCommand,
      reject: rejectCommand,
    };
    this.#pendingCommands.set(submission.commandId, {
      submission,
      promise,
      reject: rejectCommand,
    });
    this.#currentCommand = queued;
    await this.#processCommand(queued);
    if (this.#currentCommand === queued) {
      this.#currentCommand = null;
    }
    return promise;
  }

  async #processCommand(queued: QueuedCommand): Promise<void> {
    const submission = queued.submission;
    try {
      if (queued.source === "task") this.#assertTaskCommand(queued.taskToken!, submission.command);
      if (submission.command.type === "toolExecution.start" && submission.command.executionSchemaVersion !== 2) {
        throw new DomainRecordError("New Tool execution requires version 2 intent binding");
      }
      if (this.#ownedResources.size > 0 && submission.command.type === "turn.queue") {
        throw new DomainRecordError("Previous Turn task resources have not settled");
      }
    } catch (error) {
      this.#completeRejected(queued, error instanceof DomainRecordError ? error : new DomainRecordError(error instanceof Error ? error.message : String(error)));
      return;
    }
    if (queued.source === "external" && isThreadActorInternalCommand(submission.command)) {
      this.#completeRejected(queued, new ThreadActorInternalCommandError(submission.command.type));
      return;
    }
    if (
      queued.source === "external" &&
      this.#activeTurnTask &&
      threadCommandTurnId(submission.command) === this.#activeTurnTask.turnId &&
      isTurnTerminalCommand(submission.command)
    ) {
      this.#completeRejected(
        queued,
        new DomainRecordError("A live Turn task owns terminal state transitions"),
      );
      return;
    }
    let existing: ThreadRecord | null;
    try {
      existing = await awaitWithAbort(
        this.#journal.findByCommandId(submission.commandId, this.#operationAbort.signal),
        this.#operationAbort.signal,
      );
    } catch (error) {
      this.#enterFault(error);
      return;
    }
    if (this.#runtimeState === "faulted") {
      return;
    }
    if (existing) {
      const expectedPayload = threadCommandToRecordPayload(submission.command);
      if (
        existing.threadId !== this.#threadId ||
        existing.correlationId !== submission.correlationId ||
        !isDeepStrictEqual(existing.payload, expectedPayload)
      ) {
        this.#completeCollision(queued);
        return;
      }
      const result = Object.freeze({
        status: "committed" as const,
        commandId: submission.commandId,
        recordId: existing.recordId,
        recordSequence: existing.recordSequence,
        activitySequence: null,
      });
      this.#pendingCommands.delete(submission.commandId);
      this.#cacheCompleted(submission, result);
      queued.resolve(result);
      return;
    }

    let envelope: CommandEnvelope<ThreadCommand>;
    let record: ThreadRecord;
    let nextReducer: ThreadRecordReducer;
    try {
      this.#assertSteerCapacity(submission.command);
      if (this.#lastActivitySequence === Number.MAX_SAFE_INTEGER) {
        throw new RangeError("activitySequence is exhausted");
      }
      const activitySequence = this.#lastActivitySequence + 1;
      envelope = {
        schemaVersion: 1,
        commandId: submission.commandId,
        threadId: this.#threadId,
        turnId: threadCommandTurnId(submission.command),
        activitySequence,
        issuedAt: this.#clock.now().toISOString(),
        causationId: submission.causationId,
        correlationId: submission.correlationId,
        command: submission.command,
      };

      if (this.#lastRecordSequence === Number.MAX_SAFE_INTEGER) {
        throw new RangeError("recordSequence is exhausted");
      }
      const nextRecordId = recordId(this.#recordIds.next());
      const duplicateRecord = await awaitWithAbort(
        this.#journal.findByRecordId(nextRecordId, this.#operationAbort.signal),
        this.#operationAbort.signal,
      );
      if (duplicateRecord) {
        throw new Error(`Record ID source produced a duplicate ID: ${nextRecordId}`);
      }
      record = {
        storageSchemaVersion: 1,
        recordId: nextRecordId,
        recordSequence: this.#lastRecordSequence + 1,
        threadId: this.#threadId,
        recordedAt: this.#clock.now().toISOString(),
        causationId: commandRef(envelope.commandId),
        correlationId: envelope.correlationId,
        payload: threadCommandToRecordPayload(envelope.command),
      };
      nextReducer = this.#reducer ?? new ThreadRecordReducer();
      this.#commitInProgress = true;
      nextReducer.apply(record);
      this.#lastActivitySequence = activitySequence;
    } catch (error) {
      this.#commitInProgress = false;
      if (this.#operationAbort.signal.aborted) {
        return;
      }
      if (error instanceof DomainRecordError) {
        this.#completeRejected(queued, error);
        return;
      }
      this.#enterFault(error);
      return;
    }

    let durableThrough = 0;
    try {
      const appendAck = await awaitWithAbort(
        this.#journal.append(record, this.#operationAbort.signal),
        this.#operationAbort.signal,
      );
      if (appendAck.recordSequence !== record.recordSequence) {
        throw new Error("Journal append acknowledged the wrong record sequence");
      }
      const barrierAck = await awaitWithAbort(
        this.#journal.barrier(
          { throughRecordSequence: record.recordSequence },
          this.#operationAbort.signal,
        ),
        this.#operationAbort.signal,
      );
      if (barrierAck.highestDurableRecordSequence < record.recordSequence) {
        throw new Error("Journal barrier did not cover the appended record");
      }
      durableThrough = barrierAck.highestDurableRecordSequence;
    } catch (error) {
      this.#commitInProgress = false;
      this.#reducer = null;
      this.#enterFault(error);
      return;
    }
    if (this.#operationAbort.signal.aborted) {
      this.#reducer = null;
      return;
    }

    this.#reducer = nextReducer;
    this.#lastRecordSequence = record.recordSequence;
    this.#commitInProgress = false;
    this.#refreshAvailableRuntimeState();
    await this.#projectCommittedRecords(record, durableThrough);
    try {
      this.#onRecordCommitted?.(record);
    } catch {
      // Observers are advisory; a projection or UI failure must not break durability.
    }
    const result = Object.freeze({
      status: "committed" as const,
      commandId: envelope.commandId,
      recordId: record.recordId,
      recordSequence: record.recordSequence,
      activitySequence: envelope.activitySequence,
    });
    this.#pendingCommands.delete(envelope.commandId);
    this.#cacheCompleted(submission, result);
    queued.resolve(result);
  }

  async #syncProjection(): Promise<void> {
    if (!this.#projectionSync) {
      return;
    }
    try {
      await this.#projectionSync.sync(this.#threadId, this.#operationAbort.signal);
    } catch (error) {
      this.#recordProjectionFailure(error);
    }
  }

  async #projectCommittedRecords(record: ThreadRecord, confirmedThrough: number): Promise<void> {
    if (!this.#projectionSync) {
      return;
    }
    try {
      await this.#projectionSync.applyCommitted(record, confirmedThrough);
    } catch (error) {
      this.#recordProjectionFailure(error);
    }
  }

  #recordProjectionFailure(error: unknown): void {
    this.#projectionFailure = error instanceof Error ? error : new Error(String(error));
  }

  #assertSteerCapacity(command: ThreadCommand): void {
    if (command.type !== "turn.steer") {
      return;
    }
    const state = this.#reducer?.state();
    if (!state || state.thread.activeTurnId !== command.turnId) {
      return;
    }
    const itemBytes = Buffer.byteLength(command.item.text, "utf8");
    if (itemBytes > this.#maxSteerItemBytes) {
      throw new DomainRecordError("Steer input exceeds the per-item byte limit");
    }
    if (state.pendingSteers.length >= this.#maxPendingSteerItems) {
      throw new DomainRecordError("Pending steer item capacity is full");
    }
    const modelItems = new Map(state.modelItems.map((item) => [item.id, item]));
    const pendingBytes = state.pendingSteers.reduce((total, pending) => {
      const item = modelItems.get(pending.itemId);
      return total + (item?.type === "user_message" ? Buffer.byteLength(item.text, "utf8") : 0);
    }, 0);
    if (pendingBytes + itemBytes > this.#maxPendingSteerBytes) {
      throw new DomainRecordError("Pending steer byte capacity is full");
    }
  }

  #buildReducer(records: readonly ThreadRecord[]): ThreadRecordReducer {
    const reducer = new ThreadRecordReducer();
    for (const record of records) {
      reducer.apply(record);
    }
    reducer.assertValid();
    return reducer;
  }

  #completeRejected(queued: QueuedCommand, error: DomainRecordError): void {
    this.#pendingCommands.delete(queued.submission.commandId);
    queued.reject(error);
  }

  #completeCollision(queued: QueuedCommand): void {
    this.#pendingCommands.delete(queued.submission.commandId);
    queued.reject(new CommandIdCollisionError(queued.submission.commandId));
  }

  #enterFault(cause: unknown): ThreadActorFaultedError {
    if (this.#runtimeState === "faulted") {
      return this.#faultError ?? new ThreadActorFaultedError(this.#faultCause);
    }
    this.#faultCause = cause;
    this.#runtimeState = "faulted";
    this.#stopping = true;
    this.#commitInProgress = false;
    this.#reducer = null;
    this.#operationAbort.abort(cause);
    const error = new ThreadActorFaultedError(cause);
    this.#faultError = error;
    const queued = this.#mailbox.abort(error);
    for (const pending of queued) {
      this.#rejectMessage(pending, error);
    }
    if (this.#currentCommand) {
      this.#pendingCommands.delete(this.#currentCommand.submission.commandId);
      this.#currentCommand.reject(error);
    }
    for (const [id, pending] of this.#pendingCommands) {
      this.#pendingCommands.delete(id);
      pending.reject(error);
    }
    if (this.#activeTurnTask) {
      this.#activeTurnTask.scope.abort(cause);
      this.#activeTurnTask.resolveSettled();
      this.#activeTurnTask.scope.dispose();
      this.#activeTurnTask = null;
    }
    if (this.#pendingInterrupt) {
      this.#pendingInterrupt.reject(error);
      this.#pendingInterrupt = null;
    }
    return error;
  }

  #rejectMessage(message: ActorMessage, error: ThreadActorFaultedError): void {
    switch (message.kind) {
      case "command":
        this.#pendingCommands.delete(message.submission.commandId);
        message.reject(error);
        return;
      case "startTurnTask":
      case "captureSamplingStep":
      case "finishSamplingStep":
        message.reject(error);
        return;
      case "interruptTurn":
        if (this.#pendingInterrupt?.request.commandId === message.request.commandId) {
          this.#pendingInterrupt.reject(error);
          this.#pendingInterrupt = null;
        }
        return;
      case "turnTaskCompletion":
        return;
    }
  }

  #refreshAvailableRuntimeState(): void {
    this.#runtimeState = this.#activeTurnTask ? "running" : "idle";
  }

  #reusePending(
    submission: ThreadCommandSubmission,
    pending: PendingCommand,
  ): Promise<CommittedCommandResult> {
    if (!isSameCommand(submission, pending.submission)) {
      return Promise.reject(new CommandIdCollisionError(submission.commandId));
    }
    return pending.promise;
  }

  #reuseCompleted(
    submission: ThreadCommandSubmission,
    completed: CompletedCommand,
  ): Promise<CommittedCommandResult> {
    if (!isSameCommand(submission, completed.submission)) {
      return Promise.reject(new CommandIdCollisionError(submission.commandId));
    }
    return Promise.resolve(completed.result);
  }

  #cacheCompleted(submission: ThreadCommandSubmission, result: CommittedCommandResult): void {
    while (this.#completedCommands.size >= this.#completedResultCapacity) {
      const oldest = this.#completedCommands.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.#completedCommands.delete(oldest);
    }
    this.#completedCommands.set(submission.commandId, {
      submission: structuredClone(submission) as ThreadCommandSubmission,
      result,
    });
  }

  async #stop(): Promise<void> {
    if (this.#runtimeState === "faulted" || this.#runtimeState === "stopped") {
      return;
    }
    this.#stopping = true;
    if (!this.#startPromise) {
      this.#mailbox.close();
      this.#runtimeState = "stopped";
      return;
    }
    try {
      await this.#startPromise;
    } catch {
      return;
    }
    const activeTask = this.#activeTurnTask;
    if (activeTask) {
      activeTask.interruptionReason ??= "shutdown";
      activeTask.scope.abort(new Error("ThreadActor is stopping"));
      await activeTask.settled;
    }
    this.#mailbox.close();
    await this.#loopPromise;
    try {
      const closeAck = await awaitWithAbort(
        this.#journal.close(this.#operationAbort.signal),
        this.#operationAbort.signal,
      );
      if (closeAck.status !== "closed" || closeAck.closedRecordSequence !== this.#lastRecordSequence || closeAck.highestDurableRecordSequence < this.#lastRecordSequence) {
        throw new Error("Journal close did not acknowledge the actor's committed prefix");
      }
      this.#runtimeState = "stopped";
    } catch (error) {
      throw this.#enterFault(error);
    }
  }
}
