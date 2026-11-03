import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  commandId,
  correlationId,
  eventId,
  modelItemId,
  threadId,
  turnId,
  type CorrelationId,
  type DomainFailure,
  type ThreadId,
  type ThreadState,
  type TurnId,
  type TurnInterruptionReason,
  type TurnStatus,
} from "../../domain/model.js";
import { projectThreadRecordToCoreEvent, type CoreEvent } from "../../domain/core-events.js";
import type { ThreadRecord } from "../../domain/records.js";
import { AgentTurnRunner } from "../agent/agent-turn-runner.js";
import { ContextManager } from "../agent/context-manager.js";
import type { ContextWindowBudget, ThreadContextBudgetPolicy } from "../agent/context-budget.js";
import type { ContextSummarizer } from "../agent/context-summarizer.js";
import type { ModelRetryPolicy } from "../agent/model-request-retry.js";
import { projectCoreEventToPublicDrafts, type PublicDraftEvent } from "../projection/public-draft-events.js";
import { ThreadActor, type ThreadActorOptions } from "../actor/thread-actor.js";
import { ArtifactReferenceProtocol } from "../artifacts/artifact-reference-protocol.js";
import { ensureStateDirectory, type StateDirectoryPlatformHooks } from "../../adapters/persistence/state-directory.js";
import {
  createProductionThreadStorage,
  openProductionThreadProjection,
  type ProductionThreadStorage,
} from "../../adapters/persistence/production-thread-storage.js";
import type { SqliteProjectionStore } from "../../adapters/persistence/sqlite-projection-store.js";
import type { DurabilitySyncHooks } from "../../adapters/persistence/durability-sync.js";
import type { ApprovalResolver } from "../tools/approval-resolver.js";
import type { PolicyEngine } from "../tools/policy-engine.js";
import type { SideEffectSafetyGate } from "../tools/side-effect-safety-gate.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import type { ToolExecutionContext } from "../tools/tool-registry.js";
import type { JsonObject } from "../../domain/json-value.js";
import type { ModelProvider, ModelRequestLimits, ResolvedModel } from "../../ports/model-provider.js";
import type { IdSource } from "../../ports/id-source.js";
import type { CommittedCommandResult } from "../actor/thread-actor.js";
import type { AgentStreamDelta } from "../agent/stream-delta.js";

export interface AgentClientOptions {
  readonly stateRoot: string;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly configRevision?: string;
  readonly modelName?: string;
  readonly provider: ModelProvider;
  readonly tools: ToolRegistry;
  readonly toolPolicy?: PolicyEngine;
  readonly approvalResolver?: ApprovalResolver;
  readonly sideEffectSafetyGate?: SideEffectSafetyGate | ((durability: ProductionThreadStorage["durability"]) => SideEffectSafetyGate);
  readonly commitArtifact?: ToolExecutionContext["commitArtifact"];
  readonly contextBudget?: ThreadContextBudgetPolicy;
  readonly contextSummarizer?: ContextSummarizer;
  readonly enableProjection?: boolean;
  /** Called when the projection cannot start; the client continues journal-only. */
  readonly onProjectionUnavailable?: () => void;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
  readonly durabilityHooks?: DurabilitySyncHooks;
  readonly artifactLimits?: { readonly maxArtifactBytes?: number; readonly maxTotalArtifactBytes?: number; readonly minFreeBytes?: number };
  readonly maxSamplingSteps?: number;
  readonly mailboxCapacity?: number;
  readonly idPrefix?: string;
  /**
   * Deterministic id suffix for golden fixtures and replay tests. Production
   * callers must omit it so concurrent clients never collide.
   */
  readonly instanceId?: string;
  readonly requestLimits?: ModelRequestLimits;
  /** Retry budget for a single model request; tools are never re-run by it. */
  readonly retryPolicy?: Partial<ModelRetryPolicy>;
  /** Model parameters forwarded to the provider; the snapshot validates them. */
  readonly modelParameters?: JsonObject;
  /** Structured-output schema captured into every StepSnapshot. */
  readonly outputSchema?: JsonObject | null;
}

export interface AgentClientTurnResult {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly status: TurnStatus | "unknown";
  readonly failure: DomainFailure | null;
}

export interface AgentClientTurnOptions {
  readonly correlationId?: CorrelationId;
  /** Caller-chosen Turn ID; defaults to a per-client unique ID. */
  readonly turnId?: TurnId;
}

const defaultRequestLimits: ModelRequestLimits = Object.freeze({
  maxInputItems: 512,
  maxInputBytes: 1_048_576,
  inputJson: { maxDepth: 32, maxArrayItems: 1_024, maxObjectEntries: 1_024, maxStringBytes: 1_048_576, maxNodes: 65_536, maxTotalBytes: 4_194_304 },
  outputJson: { maxDepth: 32, maxArrayItems: 1_024, maxObjectEntries: 1_024, maxStringBytes: 262_144, maxNodes: 65_536, maxTotalBytes: 262_144 },
  maxEvents: 10_000,
  maxEventBytes: 524_288,
  maxResponseBytes: 8_388_608,
  maxTextBytes: 1_048_576,
  maxReasoningSummaryBytes: 262_144,
  maxToolCalls: 64,
  maxToolArgumentsBytes: 262_144,
  maxOpaqueStateItems: 32,
  maxOpaqueStateBytes: 262_144,
  maxTotalOpaqueStateBytes: 4_194_304,
});

class CounterIdSource implements IdSource {
  #index = 0;
  constructor(readonly prefix: string) {}
  next(): string {
    this.#index += 1;
    return `${this.prefix}-${this.#index}`;
  }
}

/**
 * Shared runtime facade for product surfaces (headless, TUI, app-server).
 * It owns storage, the projection, one ThreadActor and the turn loop, and
 * exposes durable-record observations as public draft events.
 */
export class AgentClient {
  readonly #options: AgentClientOptions;
  readonly #threadId: ThreadId;
  readonly #actor: ThreadActor;
  readonly #router: ReturnType<ToolRegistry["snapshot"]>;
  readonly #storage: ProductionThreadStorage;
  readonly #projection: SqliteProjectionStore | null;
  readonly #budget: ThreadContextBudgetPolicy | undefined;
  readonly #requestLimits: ModelRequestLimits;
  readonly #model: ResolvedModel;
  readonly #instanceId: string;
  readonly #ids: {
    readonly recordIds: CounterIdSource;
    readonly internalCommandIds: CounterIdSource;
    readonly commandIds: CounterIdSource;
    readonly samplingStepIds: CounterIdSource;
    readonly modelItemIds: CounterIdSource;
    readonly agentItemIds: CounterIdSource;
    readonly toolCallIds: CounterIdSource;
    readonly approvalIds: CounterIdSource;
    readonly eventIds: CounterIdSource;
  };
  readonly #artifacts: ArtifactReferenceProtocol;
  readonly #listeners = new Set<(event: PublicDraftEvent) => void>();
  readonly #deltaListeners = new Set<(delta: AgentStreamDelta) => void>();
  #activitySequence = 0;
  #turnCounter = 0;
  #activeTurn: { readonly turnId: TurnId; readonly correlationId: CorrelationId } | null = null;
  #closed = false;

  private constructor(
    options: AgentClientOptions,
    storage: ProductionThreadStorage,
    projection: SqliteProjectionStore | null,
    model: ResolvedModel,
  ) {
    this.#options = options;
    this.#model = model;
    this.#threadId = options.threadId;
    this.#storage = storage;
    this.#projection = projection;
    this.#budget = options.contextBudget;
    this.#requestLimits = options.requestLimits ?? defaultRequestLimits;
    this.#instanceId = options.instanceId ?? randomUUID();
    this.#router = options.tools.snapshot();
    // Command and Turn IDs must stay unique across client instances that share a Thread.
    const prefix = `${options.idPrefix ?? "agent"}-${this.#instanceId.slice(0, 8)}`;
    this.#ids = {
      recordIds: new CounterIdSource(`${prefix}-record`),
      internalCommandIds: new CounterIdSource(`${prefix}-internal-command`),
      commandIds: new CounterIdSource(`${prefix}-command`),
      samplingStepIds: new CounterIdSource(`${prefix}-step`),
      modelItemIds: new CounterIdSource(`${prefix}-model-item`),
      agentItemIds: new CounterIdSource(`${prefix}-agent-item`),
      toolCallIds: new CounterIdSource(`${prefix}-tool-call`),
      approvalIds: new CounterIdSource(`${prefix}-approval`),
      eventIds: new CounterIdSource(`${prefix}-event`),
    };
    this.#actor = this.#createActor();
    this.#artifacts = new ArtifactReferenceProtocol({ actor: this.#actor, artifactStore: storage.artifactStore });
  }

  static async open(options: AgentClientOptions): Promise<AgentClient> {
    if (options.stateRoot.trim().length === 0) {
      throw new TypeError("stateRoot must not be empty");
    }
    if (options.instanceId !== undefined && !/^[A-Za-z0-9]{8,32}$/.test(options.instanceId)) {
      throw new TypeError("instanceId must be 8-32 alphanumeric characters");
    }
    // Resolve once, before any storage side effect: capabilities and the opaque
    // compatibility key are provider facts, and a mismatch must fail at open
    // rather than as a per-step collector error.
    const model = await options.provider.resolveModel(options.modelName ?? "");
    if (model.provider !== options.provider.id) {
      throw new TypeError("Resolved model provider must match the ModelProvider id");
    }
    const stateRoot = path.resolve(options.stateRoot);
    ensureStateDirectory(stateRoot, options.stateDirectoryHooks ?? {});
    let projection: SqliteProjectionStore | null = null;
    if (options.enableProjection !== false) {
      try {
        projection = await openProductionThreadProjection({
          stateRoot,
          ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
        });
      } catch {
        // The journal remains authoritative; projection is optional.
        options.onProjectionUnavailable?.();
        projection = null;
      }
    }
    const storage = createProductionThreadStorage({
      threadId: options.threadId,
      stateRoot,
      ownerLabel: `agent-client:${process.pid}`,
      ...(options.stateDirectoryHooks ? { stateDirectoryHooks: options.stateDirectoryHooks } : {}),
      ...(options.durabilityHooks ? { durabilityHooks: options.durabilityHooks } : {}),
      ...(options.artifactLimits ? { artifactLimits: options.artifactLimits } : {}),
      ...(projection ? { projectionStore: projection } : {}),
    });
    const client = new AgentClient(options, storage, projection, model);
    try {
      await client.#actor.start();
      return client;
    } catch (error) {
      await projection?.close().catch(() => undefined);
      try { await storage.journal.close(); } catch { /* startup failure already surfaced */ }
      throw error;
    }
  }

  get threadId(): ThreadId {
    return this.#threadId;
  }

  snapshot(): ThreadState | null {
    return this.#actor.state();
  }

  get durability(): ProductionThreadStorage["durability"] {
    return this.#storage.durability;
  }

  get modelName(): string {
    return this.#model.model;
  }

  get configRevision(): string {
    return this.#options.configRevision ?? "config-1";
  }

  /**
   * Window budget without the estimator: surfaces may display headroom but the
   * estimator instance stays inside the runtime.
   */
  get contextWindow(): ContextWindowBudget | null {
    const budget = this.#budget;
    if (!budget) return null;
    return {
      contextWindowTokens: budget.contextWindowTokens,
      ...(budget.reserveOutputTokens === undefined ? {} : { reserveOutputTokens: budget.reserveOutputTokens }),
      ...(budget.compactAtRatio === undefined ? {} : { compactAtRatio: budget.compactAtRatio }),
    };
  }

  onEvent(listener: (event: PublicDraftEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Advisory, non-durable stream text. Subscribers must not throw and must
   * stay O(1); the committed agent item remains the authoritative content.
   */
  onDelta(listener: (delta: AgentStreamDelta) => void): () => void {
    this.#deltaListeners.add(listener);
    return () => {
      this.#deltaListeners.delete(listener);
    };
  }

  async runTurn(prompt: string, options: AgentClientTurnOptions = {}): Promise<AgentClientTurnResult> {
    if (this.#closed) {
      throw new Error("AgentClient is closed");
    }
    if (this.#activeTurn) {
      throw new Error("AgentClient already has an active Turn");
    }
    if (typeof prompt !== "string" || prompt.length === 0) {
      throw new TypeError("prompt must not be empty");
    }
    this.#turnCounter += 1;
    const currentTurn = options.turnId ?? turnId(`${this.#threadId}-turn-${this.#instanceId.slice(0, 8)}-${this.#turnCounter}`);
    const correlation = options.correlationId ?? correlationId(`${currentTurn}-correlation`);
    this.#activeTurn = { turnId: currentTurn, correlationId: correlation };
    try {
      await this.#ensureThread();
      await this.#submit(correlation, { type: "turn.queue", turnId: currentTurn });
      await this.#submit(correlation, {
        type: "turn.steer",
        turnId: currentTurn,
        item: {
          itemType: "user_message",
          itemId: modelItemId(this.#ids.modelItemIds.next()),
          threadId: this.#threadId,
          turnId: currentTurn,
          text: prompt,
        },
      });
      await this.#submit(correlation, { type: "turn.changePhase", turnId: currentTurn, from: "queued", to: "preparing" });
      await this.#submit(correlation, { type: "turn.changePhase", turnId: currentTurn, from: "preparing", to: "sampling" });
      const router = this.#router;
      await this.#actor.startTurnTask(currentTurn, correlation, new AgentTurnRunner({
        threadId: this.#threadId,
        actor: this.#actor,
        provider: this.#options.provider,
        contextManager: new ContextManager({ limits: this.#requestLimits }),
        toolRouter: router,
        ...(this.#options.retryPolicy ? { retryPolicy: this.#options.retryPolicy } : {}),
        ...(this.#options.toolPolicy ? { toolPolicy: this.#options.toolPolicy } : {}),
        ...(this.#options.approvalResolver ? { approvalResolver: this.#options.approvalResolver } : {}),
        ...(typeof this.#options.sideEffectSafetyGate === "function"
          ? { sideEffectSafetyGate: this.#options.sideEffectSafetyGate(this.#storage.durability) }
          : this.#options.sideEffectSafetyGate
            ? { sideEffectSafetyGate: this.#options.sideEffectSafetyGate }
            : {}),
        commitArtifact: this.#options.commitArtifact ?? (async (content, signal) => {
          const reference = await this.#artifacts.commit({
            threadId: this.#threadId,
            content,
            commandId: commandId(this.#ids.commandIds.next()),
            correlationId: this.#activeTurn?.correlationId ?? correlationId("agent-client-artifact"),
            signal,
          });
          return reference.reference;
        }),
        ids: {
          samplingStepIds: this.#ids.samplingStepIds,
          commandIds: this.#ids.commandIds,
          modelItemIds: this.#ids.modelItemIds,
          agentItemIds: this.#ids.agentItemIds,
          toolCallIds: this.#ids.toolCallIds,
          approvalIds: this.#ids.approvalIds,
        },
        correlationId: correlation,
        maxSamplingSteps: this.#options.maxSamplingSteps ?? 8,
        onDelta: (delta) => this.#emitDelta(delta),
      }));
      await this.#actor.waitForTurnTask();
      const state = this.#actor.state();
      const turn = state?.turns.find((candidate) => candidate.id === currentTurn) ?? null;
      return {
        threadId: this.#threadId,
        turnId: currentTurn,
        status: turn?.status ?? "unknown",
        failure: turn?.terminalFailure ?? null,
      };
    } finally {
      this.#activeTurn = null;
    }
  }

  /** Adapter for CliInterruptCoordinator; keeps actor internals private. */
  interruptTarget(): {
    interruptTurn(request: Parameters<ThreadActor["interruptTurn"]>[0]): Promise<void>;
    stop(): Promise<void>;
    abort(cause?: unknown): void;
  } {
    return {
      interruptTurn: (request) => this.#actor.interruptTurn(request),
      stop: () => this.#actor.stop(),
      abort: (cause) => this.#actor.abort(cause),
    };
  }

  async interrupt(reason: TurnInterruptionReason = "user"): Promise<void> {
    const active = this.#activeTurn;
    if (!active) {
      return;
    }
    await this.#actor.interruptTurn({
      commandId: commandId(this.#ids.commandIds.next()),
      turnId: active.turnId,
      reason,
      correlationId: active.correlationId,
    });
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#listeners.clear();
    this.#deltaListeners.clear();
    try {
      await this.#actor.stop();
    } finally {
      try { await this.#storage.journal.close(); } catch { /* already terminal */ }
      await this.#projection?.close().catch(() => undefined);
    }
  }

  #createActor(): ThreadActor {
    return new ThreadActor({
      threadId: this.#threadId,
      mailboxCapacity: this.#options.mailboxCapacity ?? 64,
      completedResultCapacity: 64,
      journal: this.#storage.journal,
      ...(this.#storage.projectionSync ? { projectionSync: this.#storage.projectionSync } : {}),
      clock: { now: () => new Date() },
      recordIds: this.#ids.recordIds,
      internalCommandIds: this.#ids.internalCommandIds,
      stepSnapshotMaterialSource: (request) => this.#material(request),
      stepSnapshotLimits: stepSnapshotLimits,
      ...(this.#budget ? { contextBudget: this.#budget } : {}),
      ...(this.#options.contextSummarizer ? { contextSummarizer: this.#options.contextSummarizer } : {}),
      onRecordCommitted: (record) => this.#emit(record),
      maxPendingSteerItems: 8,
      // The first prompt of a Turn also arrives as a steer item, so this is the
      // effective user-message ceiling; 4 KiB rejected ordinary pasted logs.
      maxPendingSteerBytes: 1_048_576,
      maxSteerItemBytes: 262_144,
    });
  }

  #material(request: Parameters<ThreadActorOptions["stepSnapshotMaterialSource"]>[0]) {
    return {
      model: {
        provider: this.#model.provider,
        model: this.#model.model,
        capabilities: this.#model.capabilities,
        opaqueStateCompatibilityKey: this.#model.opaqueStateCompatibilityKey,
        parameters: this.#options.modelParameters ?? {},
        outputSchema: this.#options.outputSchema ?? null,
      },
      tools: {
        catalogRevision: this.#router.catalogRevision,
        visibleSpecsHash: this.#router.visibleSpecsHash,
        entries: this.#router.entries,
        visibleSpecs: this.#router.visibleSpecs,
      },
      environment: {
        cwd: path.resolve(this.#options.workspaceRoot, this.#options.cwd ?? "."),
        workspaceRoots: [path.resolve(this.#options.workspaceRoot)],
        platform: process.platform,
        shell: process.env.SHELL ?? "sh",
        gitHead: null,
      },
      context: {
        windowId: `window-${request.stepId}`,
        itemIds: request.state.modelItems.map(({ id }) => id),
        fragments: [],
        estimatedTokens: 0,
        compactionCheckpointId: null,
      },
      policyRevision: "policy-1",
    };
  }

  async #ensureThread(): Promise<void> {
    if (this.#actor.state() !== null) {
      return;
    }
    await this.#submit(correlationId("agent-client-create"), {
      type: "thread.create",
      configRevision: this.#options.configRevision ?? "config-1",
    });
  }

  #submit(correlation: CorrelationId, command: Parameters<ThreadActor["submit"]>[0]["command"]): Promise<CommittedCommandResult> {
    return this.#actor.submit({
      commandId: commandId(this.#ids.commandIds.next()),
      causationId: null,
      correlationId: correlation,
      command,
    });
  }

  #emitDelta(delta: AgentStreamDelta): void {
    for (const listener of this.#deltaListeners) {
      try {
        listener(delta);
      } catch {
        // Observers are advisory.
      }
    }
  }

  #emit(record: ThreadRecord): void {
    if (this.#listeners.size === 0) {
      return;
    }
    this.#activitySequence += 1;
    let core: CoreEvent;
    try {
      core = projectThreadRecordToCoreEvent(record, {
        eventId: eventId(this.#ids.eventIds.next()),
        activitySequence: this.#activitySequence,
      });
    } catch {
      return;
    }
    const publicEvents = projectCoreEventToPublicDrafts(core);
    for (const publicEvent of publicEvents) {
      for (const listener of this.#listeners) {
        try {
          listener(publicEvent);
        } catch {
          // Observers are advisory.
        }
      }
    }
  }
}

const stepSnapshotLimits: ThreadActorOptions["stepSnapshotLimits"] = {
  maxTools: 8,
  maxContextItems: 64,
  maxContextFragments: 8,
  maxFragmentBytes: 4_096,
  maxTotalFragmentBytes: 8_192,
  maxParametersBytes: 1_024,
  maxToolSchemaBytes: 4_096,
  maxTotalToolSchemaBytes: 8_192,
  maxEstimatedTokens: 100_000,
  jsonValue: { maxDepth: 12, maxArrayItems: 64, maxObjectEntries: 64, maxStringBytes: 4_096, maxNodes: 512, maxTotalBytes: 8_192 },
};
