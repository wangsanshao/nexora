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
  type ModelItem,
  type ThreadId,
  type ThreadState,
  type TurnId,
  type TurnInterruptionReason,
  type TurnStatus,
} from "../../domain/model.js";
import { projectThreadRecordToCoreEvent, type CoreEvent } from "../../domain/core-events.js";
import type { CapturedContextFragment, ModelCapabilities } from "../../domain/step-snapshot.js";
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
import { cloneJsonValue, deepFreeze, type JsonObject } from "../../domain/json-value.js";
import { createDefaultConfig, defaultMaxSamplingSteps, resolveConfig } from "../config/resolver.js";
import type { ConfigModelSelection, ConfigPatch } from "../config/schema.js";
import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import { ModelProviderError, parseResolvedModel, type ModelProvider, type ModelRequestLimits, type ResolvedModel } from "../../ports/model-provider.js";
import { copyImageInputs } from "../agent/image-input.js";
import { imageInputsFitBudget, type UserImage } from "../../domain/image-input.js";
import { HeuristicTokenEstimator } from "../../adapters/model/heuristic-token-estimator.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY, compactionSummaryFragmentKey } from "../../domain/compaction.js";
import { assembleContextFragments } from "../context/context-assembler.js";
import type { IdSource } from "../../ports/id-source.js";
import { nullLogger, type Logger } from "../../ports/logger.js";
import { nullTelemetry, type Telemetry, type TelemetrySpan } from "../../ports/telemetry.js";
import type { CommittedCommandResult } from "../actor/thread-actor.js";
import type { AgentStreamDelta } from "../agent/stream-delta.js";
import { RUNTIME_STEP_SNAPSHOT_LIMITS } from "./step-snapshot-limits.js";

export interface AgentClientOptions {
  readonly stateRoot: string;
  /** Startup cancellation only; active Turns retain their own cancellation tree. */
  readonly signal?: AbortSignal;
  readonly threadId: ThreadId;
  readonly workspaceRoot: string;
  readonly cwd?: string;
  /**
   * User home for the user-layer rule file (`~/.nexora/AGENTS.md`, ADR-0051).
   * Absent means no user rules are read; the CLI resolves this from
   * configuration (`configuration.homeDirectory ?? homedir()`), while tests
   * point it at a temp directory so the real home is never touched.
   */
  readonly homeDirectory?: string;
  readonly configRevision?: string;
  readonly policyRevision?: string;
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
  /**
   * Builds the provider for a Turn that selects a different model. Absent means
   * the client stays on the provider it was opened with.
   */
  readonly resolveModelProvider?: (selection: ConfigModelSelection) => Promise<ModelProvider>;
  /** Structured-output schema captured into every StepSnapshot. */
  readonly outputSchema?: JsonObject | null;
  /** Operational logging only; never content, and never allowed to fail a Turn. */
  readonly logger?: Logger;
  /** Opt-in telemetry; the null implementation is used when absent. */
  readonly telemetry?: Telemetry;
}

export interface AgentClientTurnResult {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly status: TurnStatus | "unknown";
  readonly failure: DomainFailure | null;
}

export interface AgentClientTurnOptions {
  readonly correlationId?: CorrelationId;
  /** Internal sampling-only overrides; never change storage, model identity or permissions. */
  readonly configOverrides?: Pick<ConfigPatch, "model" | "modelParameters" | "retryPolicy">;
  /** Caller-chosen Turn ID; defaults to a per-client unique ID. */
  readonly turnId?: TurnId;
  /** Owned before asynchronous preparation; canonical history stores only artifact references. */
  readonly images?: readonly { readonly content: Uint8Array }[];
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
  maxImages: 4,
  maxImageBytes: 524_288,
  maxTotalImageBytes: 1_048_576,
  maxEncodedImageBytes: 1_398_112,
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
  /** The model the running Turn selected; falls back to the opened model. */
  #turnModel: ResolvedModel | null = null;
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
  readonly #logger: Logger;
  readonly #telemetry: Telemetry;
  readonly #listeners = new Set<(event: PublicDraftEvent) => void>();
  readonly #deltaListeners = new Set<(delta: AgentStreamDelta) => void>();
  #activitySequence = 0;
  #turnCounter = 0;
  #activeTurn: { readonly turnId: TurnId; readonly correlationId: CorrelationId } | null = null;
  #closed = false;
  #turnSamplingConfig: { readonly modelParameters: JsonObject; readonly retryPolicy: Partial<ModelRetryPolicy>; readonly revision: string } | null = null;
  /** Standing fragments (rules + skills) frozen at the start of the running Turn (ADR-0051/0052). */
  #turnStandingFragments: readonly CapturedContextFragment[] = [];
  #preparation: {
    readonly controller: AbortController;
    readonly settled: Promise<void>;
    reason: TurnInterruptionReason;
  } | null = null;

  private constructor(
    options: AgentClientOptions,
    storage: ProductionThreadStorage,
    projection: SqliteProjectionStore | null,
    model: ResolvedModel,
  ) {
    this.#options = options;
    this.#model = model;
    this.#logger = (options.logger ?? nullLogger).child({ threadId: options.threadId });
    this.#logger.info("storage.durability", {
      status: storage.durability.tier,
      code: storage.durability.reasonCode,
    });
    this.#telemetry = options.telemetry ?? nullTelemetry;
    this.#threadId = options.threadId;
    this.#storage = storage;
    this.#projection = projection;
    this.#budget = options.contextBudget;
    this.#requestLimits = options.requestLimits ?? defaultRequestLimits;
    this.#instanceId = options.instanceId ?? randomUUID();
    this.#router = options.tools.snapshot(RUNTIME_STEP_SNAPSHOT_LIMITS.maxTools);
    if (this.#router.skipped.length > 0) {
      this.#logger.warn("tools.skipped", {
        skipped: this.#router.skipped.length,
        limit: RUNTIME_STEP_SNAPSHOT_LIMITS.maxTools,
        names: this.#router.skipped,
      });
    }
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
    options.signal?.throwIfAborted();
    // Own configuration before provider resolution or storage acquisition can await or fail.
    options = {
      ...options,
      ...(options.modelParameters ? { modelParameters: deepFreeze(cloneJsonValue(options.modelParameters, defaultRequestLimits.inputJson)) as JsonObject } : {}),
      ...(options.retryPolicy ? { retryPolicy: Object.freeze({ ...options.retryPolicy }) } : {}),
    };
    if (options.stateRoot.trim().length === 0) {
      throw new TypeError("stateRoot must not be empty");
    }
    if (options.instanceId !== undefined && !/^[A-Za-z0-9]{8,32}$/.test(options.instanceId)) {
      throw new TypeError("instanceId must be 8-32 alphanumeric characters");
    }
    // Resolve once, before any storage side effect: capabilities and the opaque
    // compatibility key are provider facts, and a mismatch must fail at open
    // rather than as a per-step collector error.
    const model = parseResolvedModel(await options.provider.resolveModel(options.modelName ?? ""));
    if (model.provider !== options.provider.id) {
      throw new TypeError("Resolved model provider must match the ModelProvider id");
    }
    options.signal?.throwIfAborted();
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
    if (options.signal?.aborted) {
      await projection?.close().catch(() => undefined);
      options.signal.throwIfAborted();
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

  /** Tools dropped by the snapshot cap; a surface can report them as a hint. */
  skippedTools(): readonly string[] {
    return this.#router.skipped;
  }

  /** Provider name the client was opened with, for display and switching. */
  get modelProvider(): string {
    return this.#model.provider;
  }

  /** Surfaces reject unsupported input before a Turn exists. */
  get modelCapabilities(): ModelCapabilities {
    return { ...this.#model.capabilities };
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
      ...(budget.compactAtTokens === undefined ? {} : { compactAtTokens: budget.compactAtTokens }),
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
    if (typeof prompt !== "string" || (prompt.length === 0 && !options.images?.length)) {
      throw new TypeError("prompt must not be empty without images");
    }
    if (Buffer.byteLength(prompt, "utf8") > 262_144) {
      throw new RangeError("Prompt exceeds the per-item byte limit");
    }
    // A Turn that selects another model re-resolves the provider before any
    // capability check, so images are judged against the model that will run.
    const selection = options.configOverrides?.model;
    let turnModel = this.#model;
    let turnProvider = this.#options.provider;
    if (selection !== undefined && (selection.provider !== this.#model.provider || selection.id !== this.#model.model)) {
      if (this.#options.resolveModelProvider === undefined) {
        throw new ModelProviderError("Model switching is not available for this client", {
          kind: "protocol", code: "model_switch_unavailable", requestId: null,
        });
      }
      turnProvider = await this.#options.resolveModelProvider(selection);
      turnModel = parseResolvedModel(await turnProvider.resolveModel(selection.id));
      if (turnModel.provider !== turnProvider.id) {
        throw new TypeError("Resolved model provider must match the ModelProvider id");
      }
    }
    const uploads = copyImageInputs(options.images ?? []);
    if (!imageInputsFitBudget(uploads.map((upload) => upload.content.byteLength), {
      ...this.#requestLimits, maxImageStringBytes: this.#requestLimits.inputJson.maxStringBytes,
    })) {
      throw new ModelProviderError("Image input exceeds request limits", {
        kind: "protocol", code: "image_request_limits_exceeded", requestId: null,
      });
    }
    if (uploads.length > 0 && !turnModel.capabilities.imageInput) {
      throw new ModelProviderError("Model does not support image input", {
        kind: "protocol", code: "image_input_not_supported", requestId: null,
      });
    }
    if (uploads.length > 0 && !this.#storage.supportsImageInput) {
      throw new ModelProviderError("Images require segmented thread storage", {
        kind: "protocol", code: "image_storage_not_supported", requestId: null,
      });
    }
    if (options.configOverrides !== undefined) {
      const resolved = resolveConfig({
        defaults: createDefaultConfig({ stateDir: this.#options.stateRoot, modelName: this.#model.model }),
        user: {
          ...(this.#options.retryPolicy ? { retryPolicy: this.#options.retryPolicy } : {}),
        },
        turn: options.configOverrides,
      });
      // File config has a strict subset; existing provider-specific runtime parameters stay intact.
      const modelParameters = { ...this.#options.modelParameters, ...resolved.config.modelParameters };
      this.#turnSamplingConfig = {
        modelParameters, retryPolicy: resolved.config.retryPolicy,
        revision: hashCanonicalJson({
          baseRevision: this.configRevision,
          modelParameters,
          retryPolicy: { ...resolved.config.retryPolicy },
          // The selected model is part of what makes this Turn's sampling
          // configuration different, so it belongs in the revision.
          model: { provider: turnModel.provider, id: turnModel.model },
        }),
      };
    }
    this.#turnCounter += 1;
    const currentTurn = options.turnId ?? turnId(`${this.#threadId}-turn-${this.#instanceId.slice(0, 8)}-${this.#turnCounter}`);
    const correlation = options.correlationId ?? correlationId(`${currentTurn}-correlation`);
    this.#activeTurn = { turnId: currentTurn, correlationId: correlation };
    // Everything captured during this Turn (snapshot material, spans) must
    // describe the model that is actually running, not the opened one.
    this.#turnModel = turnModel;
    const turnLogger = this.#logger.child({ turnId: currentTurn });
    const turnStartedMs = Date.now();
    const turnSpan = this.#telemetry.startSpan("nexora.turn", { provider: turnModel.provider, model: turnModel.model });
    turnLogger.info("turn.started", { imageCount: uploads.length });
    let resolvePreparation!: () => void;
    const preparation = {
      controller: new AbortController(),
      settled: new Promise<void>((resolve) => { resolvePreparation = resolve; }),
      reason: "user" as TurnInterruptionReason,
    };
    this.#preparation = preparation;
    const signal = preparation.controller.signal;
    let queued = false;
    let runnerStarted = false;
    const finishPreparation = (): void => {
      if (this.#preparation === preparation) this.#preparation = null;
      resolvePreparation();
    };
    try {
      // Freeze this Turn's standing fragments before any Step can read them, so
      // every Step sees identical rule and skill content even if the source
      // changes mid-Turn. Mention detection runs here, before material freeze.
      this.#turnStandingFragments = assembleContextFragments({
        ...(this.#options.homeDirectory === undefined ? {} : { homeDirectory: this.#options.homeDirectory }),
        prompt,
        logger: turnLogger,
      });
      await this.#ensureThread();
      signal.throwIfAborted();
      const images: UserImage[] = [];
      for (const upload of uploads) {
        signal.throwIfAborted();
        const artifact = await this.#storage.artifactStore.put({ threadId: this.#threadId, content: upload.content }, signal);
        images.push({ artifact, ...upload.metadata });
      }
      signal.throwIfAborted();
      await this.#submit(correlation, { type: "turn.queue", turnId: currentTurn });
      queued = true;
      signal.throwIfAborted();
      await this.#submit(correlation, {
        type: "turn.steer",
        turnId: currentTurn,
        item: {
          itemType: "user_message",
          itemId: modelItemId(this.#ids.modelItemIds.next()),
          threadId: this.#threadId,
          turnId: currentTurn,
          text: prompt,
          ...(images.length > 0 ? { images } : {}),
        },
      });
      signal.throwIfAborted();
      await this.#submit(correlation, { type: "turn.changePhase", turnId: currentTurn, from: "queued", to: "preparing" });
      signal.throwIfAborted();
      await this.#submit(correlation, { type: "turn.changePhase", turnId: currentTurn, from: "preparing", to: "sampling" });
      signal.throwIfAborted();
      const router = this.#router;
      await this.#actor.startTurnTask(currentTurn, correlation, new AgentTurnRunner({
        threadId: this.#threadId,
        logger: turnLogger,
        telemetry: this.#telemetry,
        turnSpan,
        actor: this.#actor,
        provider: turnProvider,
        contextManager: new ContextManager({ limits: this.#requestLimits, artifactStore: this.#storage.artifactStore, threadId: this.#threadId }),
        toolRouter: router,
        ...(this.#turnSamplingConfig ? { retryPolicy: this.#turnSamplingConfig.retryPolicy }
          : this.#options.retryPolicy ? { retryPolicy: this.#options.retryPolicy } : {}),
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
        maxSamplingSteps: this.#options.maxSamplingSteps ?? defaultMaxSamplingSteps,
        onDelta: (delta) => this.#emitDelta(delta),
      }));
      runnerStarted = true;
      // An interrupt may have arrived while startTurnTask awaited the actor.
      if (signal.aborted) {
        await this.#actor.interruptTurn({
          commandId: commandId(this.#ids.commandIds.next()), turnId: currentTurn,
          reason: preparation.reason, correlationId: correlation,
        });
      }
      finishPreparation();
      await this.#actor.waitForTurnTask();
      const state = this.#actor.state();
      const turn = state?.turns.find((candidate) => candidate.id === currentTurn) ?? null;
      const status = turn?.status ?? "unknown";
      const code = turn?.terminalFailure?.code ?? null;
      turnLogger.info("turn.completed", {
        status,
        code,
        durationMs: Date.now() - turnStartedMs,
      });
      turnSpan.end(status === "failed" ? "error" : "ok", { status, ...(code === null ? {} : { code }) });
      this.#telemetry.histogram("nexora.turn.duration", Date.now() - turnStartedMs, { status });
      return {
        threadId: this.#threadId,
        turnId: currentTurn,
        status: turn?.status ?? "unknown",
        failure: turn?.terminalFailure ?? null,
      };
    } catch (error) {
      const failureKind = error instanceof ModelProviderError ? error.failure.kind : "internal";
      turnLogger.error("turn.failed", {
        code: failureKind,
        durationMs: Date.now() - turnStartedMs,
      }, error);
      turnSpan.end("error", { code: failureKind });
      this.#telemetry.histogram("nexora.turn.duration", Date.now() - turnStartedMs, { status: "failed" });
      if (!queued || runnerStarted) {
        if (signal.aborted && !queued) {
          throw new ModelProviderError("Image preparation aborted", { kind: "aborted" });
        }
        throw error;
      }
      // Input was queued, but setup failed before a task owned the Turn. A
      // healthy actor must settle that queued Turn instead of leaving it busy.
      const turn = this.#actor.state()?.turns.find((candidate) => candidate.id === currentTurn);
      if (turn && !["completed", "failed", "interrupted", "recoverable"].includes(turn.status)) {
        if (signal.aborted) {
          await this.#actor.interruptTurn({
            commandId: commandId(this.#ids.commandIds.next()), turnId: currentTurn,
            reason: preparation.reason, correlationId: correlation,
          });
        } else {
          await this.#submit(correlation, {
            type: "turn.fail", turnId: currentTurn,
            failure: { code: "turn_preparation_failed", message: "Turn input preparation failed" },
          });
        }
      }
      if (!signal.aborted) throw error;
      return { threadId: this.#threadId, turnId: currentTurn, status: "interrupted", failure: null };
    } finally {
      finishPreparation();
      this.#activeTurn = null;
      this.#turnModel = null;
      this.#turnSamplingConfig = null;
      this.#turnStandingFragments = [];
    }
  }

  /** Adapter for CliInterruptCoordinator; keeps actor internals private. */
  interruptTarget(): {
    interruptTurn(request: Parameters<ThreadActor["interruptTurn"]>[0]): Promise<void>;
    stop(): Promise<void>;
    abort(cause?: unknown): void;
  } {
    return {
      interruptTurn: (request) => this.#interrupt(request),
      stop: () => this.close(),
      abort: (cause) => {
        this.#preparation?.controller.abort();
        this.#actor.abort(cause);
      },
    };
  }

  async interrupt(reason: TurnInterruptionReason = "user"): Promise<void> {
    const active = this.#activeTurn;
    if (!active) {
      return;
    }
    await this.#interrupt({
      commandId: commandId(this.#ids.commandIds.next()),
      turnId: active.turnId,
      reason,
      correlationId: active.correlationId,
    });
  }

  async #interrupt(request: Parameters<ThreadActor["interruptTurn"]>[0]): Promise<void> {
    const preparation = this.#preparation;
    if (preparation && this.#activeTurn?.turnId === request.turnId) {
      preparation.reason = request.reason;
      preparation.controller.abort();
      await preparation.settled;
      return;
    }
    await this.#actor.interruptTurn(request);
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#listeners.clear();
    this.#deltaListeners.clear();
    try {
      const preparation = this.#preparation;
      if (preparation) {
        preparation.reason = "shutdown";
        preparation.controller.abort();
        await preparation.settled;
      }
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
      stepSnapshotLimits: RUNTIME_STEP_SNAPSHOT_LIMITS,
      ...(this.#budget ? { contextBudget: this.#budget } : {}),
      imageInputBudget: {
        limits: { ...this.#requestLimits, maxImageStringBytes: this.#requestLimits.inputJson.maxStringBytes },
        estimator: this.#budget?.estimator ?? new HeuristicTokenEstimator(),
      },
      ...(this.#options.contextSummarizer ? { contextSummarizer: this.#options.contextSummarizer } : {}),
      onRecordCommitted: (record) => this.#emit(record),
      maxPendingSteerItems: 8,
      // The first prompt of a Turn also arrives as a steer item, so this is the
      // effective user-message ceiling; 4 KiB rejected ordinary pasted logs.
      maxPendingSteerBytes: 1_048_576,
      maxSteerItemBytes: 262_144,
    });
  }

  /**
   * Synchronous StepSnapshot material, called once per Step by the actor.
   *
   * Standing fragments (rules, skill catalog, explicitly mentioned skills) are
   * resolved and frozen once at the start of `runTurn` by the ContextAssembler
   * (ADR-0051/0052) and merged here next to the compaction summary. This method
   * never does I/O: every Step of a Turn sees identical fragments. Ordering and the priority bands are applied later by
   * `captureStepSnapshot`, and fragment and tool-spec size is charged by the
   * actor's context budget, so a producer only has to supply
   * `{ key, role: "system", priority, content, contentHash }` and stay below
   * `RUNTIME_STEP_SNAPSHOT_LIMITS`.
   */
  #material(request: Parameters<ThreadActorOptions["stepSnapshotMaterialSource"]>[0]) {
    const active = this.#turnModel ?? this.#model;
    const checkpoint = request.state.checkpoints.at(-1);
    const retained = new Set(checkpoint?.retainedItemIds);
    const items = request.state.modelItems.filter((item) => (!checkpoint || retained.has(item.id)
      || item.appendedRecordSequence > checkpoint.sourceRecordSequence)
      && isOpaqueStateReplayable(item, active));
    return {
      model: {
        provider: active.provider,
        model: active.model,
        capabilities: active.capabilities,
        opaqueStateCompatibilityKey: active.opaqueStateCompatibilityKey,
        parameters: this.#turnSamplingConfig?.modelParameters ?? this.#options.modelParameters ?? {},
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
        itemIds: items.map(({ id }) => id),
        fragments: [
          ...this.#turnStandingFragments,
          ...(checkpoint?.summary ? [{
            key: compactionSummaryFragmentKey(checkpoint.checkpointId), role: "system" as const, priority: COMPACTION_SUMMARY_FRAGMENT_PRIORITY,
            content: checkpoint.summary.text, contentHash: checkpoint.summary.sha256,
          }] : []),
        ],
        estimatedTokens: 0,
        compactionCheckpointId: checkpoint?.checkpointId ?? null,
      },
      configRevision: this.#turnSamplingConfig?.revision ?? this.#options.configRevision ?? "config-1",
      policyRevision: this.#options.policyRevision ?? "policy-1",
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

/**
 * Opaque state may only be replayed to the provider that issued it: another
 * vendor would receive a signature or reasoning trace it never produced.
 */
export function isOpaqueStateReplayable(item: ModelItem, model: ResolvedModel): boolean {
  if (item.type !== "provider_opaque_state") return true;
  return model.capabilities.providerOpaqueState
    && item.provider === model.provider
    && item.compatibilityKey === model.opaqueStateCompatibilityKey;
}
