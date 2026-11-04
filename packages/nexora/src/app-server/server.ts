import type { AgentClient } from "../application/client/agent-client.js";
import { copyImageInputs } from "../application/agent/image-input.js";
import type { ApprovalQueue } from "../application/approval/approval-queue.js";
import type { PublicDraftEvent } from "../application/projection/public-draft-events.js";
import type { ThreadId, ThreadState, TurnStatus } from "../domain/model.js";
import { threadId as brandedThreadId } from "../domain/model.js";
import {
  appServerCapabilities,
  appServerLimits,
  appServerProtocol,
  appServerRevision,
  appServerUnsupportedMethods,
} from "../protocol/app-server/experimental.js";
import type { AppServerNotification } from "../protocol/app-server/notifications.js";
import {
  approvalRequestedNotification,
  faultNotification,
  projectDraftEventToNotification,
  projectStreamDeltaToNotification,
  threadStartedNotification,
} from "../protocol/app-server/notifications.js";
import {
  applicationError,
  appServerErrorCodes,
  internalError,
  invalidParams,
  jsonRpcErrorCodes,
  methodNotFound,
  parseError,
  type JsonRpcErrorObject,
} from "../protocol/app-server/errors.js";
import {
  validateApprovalRespondParams,
  validateCreateThreadParams,
  validateEmptyParams,
  validateInitializeParams,
  validateThreadListParams,
  validateThreadParams,
  validateTurnStartParams,
} from "../protocol/app-server/params.js";
import { readNdjsonLines } from "../transports/stdio-jsonrpc/ndjson-reader.js";
import { NdjsonWriter } from "../transports/stdio-jsonrpc/ndjson-writer.js";

export interface AppServerThreadSummary {
  readonly threadId: string;
  readonly lifecycle: string;
  readonly updatedAtMs: number;
  readonly activeTurnId: string | null;
}

export interface AppServerOptions {
  readonly client: AgentClient;
  /** Opens (or creates) another Thread; used by thread/create and thread/resume. */
  readonly openThread: (threadId: ThreadId) => Promise<AgentClient>;
  readonly approval?: ApprovalQueue;
  readonly listThreads?: (limit: number) => Promise<readonly AppServerThreadSummary[]>;
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly stdout: NodeJS.WritableStream;
  readonly stderr?: { write(text: string): unknown };
  readonly newThreadId?: () => string;
  readonly maxLineBytes?: number;
  readonly maxQueuedNotifications?: number;
}

interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}

const activeStatuses: ReadonlySet<TurnStatus> = new Set<TurnStatus>([
  "queued",
  "preparing",
  "sampling",
  "executingTools",
  "awaitingApproval",
  "compacting",
]);

const methodNames = new Set<string>([
  "initialize",
  "thread/create",
  "thread/resume",
  "thread/list",
  "thread/read",
  "turn/start",
  "turn/interrupt",
  "approval/respond",
  "config/read",
  "model/list",
  "shutdown",
]);

/**
 * Experimental JSON-RPC 2.0 server over NDJSON/stdio.
 *
 * Durable notifications are emitted in commit order with a monotonic `seq`.
 * When the outgoing queue overflows the server emits a `fault` notification and
 * stops publishing until the client resyncs through `thread/read`.
 */
export class AppServer {
  readonly #options: AppServerOptions;
  readonly #writer: NdjsonWriter;
  #client: AgentClient;
  #seq = 0;
  #initialized = false;
  #needsResync = false;
  #shutdown = false;
  #unsubscribeClient: (() => void) | null = null;
  #unsubscribeApproval: (() => void) | null = null;
  #inFlight = 0;
  #lastApprovalId: string | null = null;

  constructor(options: AppServerOptions) {
    this.#options = options;
    this.#client = options.client;
    this.#writer = new NdjsonWriter(options.stdout, options.maxQueuedNotifications ?? appServerLimits.maxQueuedNotifications);
  }

  get threadId(): string {
    return this.#client.threadId;
  }

  async run(): Promise<number> {
    this.#bind();
    this.#subscribeApprovals();
    try {
      for await (const line of readNdjsonLines(this.#options.stdin, this.#options.maxLineBytes ?? appServerLimits.maxLineBytes)) {
        if (line.kind === "too_long") {
          this.#respond({ jsonrpc: "2.0", id: null, error: invalidParams("Request line exceeds the byte limit") });
          return 1;
        }
        await this.#handleLine(line.text);
        if (this.#shutdown) return 0;
      }
      return 0;
    } finally {
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
      this.#unsubscribeApproval?.();
      this.#unsubscribeApproval = null;
      this.#options.approval?.close();
      await this.#client.close().catch(() => undefined);
    }
  }

  async #handleLine(text: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.#respond({ jsonrpc: "2.0", id: null, error: parseError });
      return;
    }
    const message = asMessage(parsed);
    if (message === null) {
      this.#respond({
        jsonrpc: "2.0",
        id: extractId(parsed),
        error: { code: jsonRpcErrorCodes.invalidRequest, message: "Invalid request" },
      });
      return;
    }
    // JSON-RPC notifications must not be answered; the protocol has none yet.
    if (message.kind === "notification") return;
    const request = message.request;
    if (this.#inFlight >= appServerLimits.maxPendingRequests) {
      this.#respond({ jsonrpc: "2.0", id: request.id, error: applicationError(appServerErrorCodes.serverBusy, "Too many pending requests") });
      return;
    }
    this.#inFlight += 1;
    try {
      this.#respond(await this.#dispatch(request));
    } finally {
      this.#inFlight -= 1;
    }
  }

  async #dispatch(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    const method = request.method;
    if ((appServerUnsupportedMethods as readonly string[]).includes(method)) {
      return {
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: jsonRpcErrorCodes.methodNotFound,
          message: `${method} is not supported yet`,
          data: { code: appServerErrorCodes.unsupportedMethod },
        },
      };
    }
    if (!methodNames.has(method)) {
      return { jsonrpc: "2.0", id: request.id, error: methodNotFound(method) };
    }
    if (!this.#initialized && method !== "initialize" && method !== "shutdown") {
      return { jsonrpc: "2.0", id: request.id, error: applicationError(appServerErrorCodes.notInitialized, "initialize must be called first") };
    }
    try {
      return await this.#call(method, request);
    } catch (error) {
      this.#diagnostic(`app-server ${method} failed: ${error instanceof Error ? error.message : String(error)}`);
      return { jsonrpc: "2.0", id: request.id, error: internalError() };
    }
  }

  async #call(method: string, request: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = request.id;
    switch (method) {
      case "initialize": {
        const params = validateInitializeParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        if (params.value.protocolRevision !== undefined && params.value.protocolRevision !== appServerRevision) {
          return {
            jsonrpc: "2.0",
            id,
            error: applicationError(
              appServerErrorCodes.unsupportedProtocolRevision,
              `Only protocol revision ${appServerRevision} is supported`,
            ),
          };
        }
        this.#initialized = true;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocol: appServerProtocol,
            revision: appServerRevision,
            capabilities: { ...appServerCapabilities },
            threadId: this.#client.threadId,
            lastSequence: this.#seq,
          },
        };
      }
      case "thread/create": {
        const params = validateCreateThreadParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        if (this.#running()) {
          return { jsonrpc: "2.0", id, error: applicationError(appServerErrorCodes.turnInProgress, "Interrupt the Turn before switching Thread") };
        }
        const nextId = params.value.threadId ?? (this.#options.newThreadId ?? defaultThreadId)();
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(nextId)) {
          return { jsonrpc: "2.0", id, error: invalidParams("threadId must match ^[A-Za-z0-9._:-]{1,128}$") };
        }
        await this.#switchThread(brandedThreadId(nextId));
        return { jsonrpc: "2.0", id, result: { threadId: this.#client.threadId } };
      }
      case "thread/resume": {
        const params = validateThreadParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        if (this.#running()) {
          return { jsonrpc: "2.0", id, error: applicationError(appServerErrorCodes.turnInProgress, "Interrupt the Turn before switching Thread") };
        }
        if (params.value.threadId !== this.#client.threadId) {
          await this.#switchThread(brandedThreadId(params.value.threadId));
        }
        return { jsonrpc: "2.0", id, result: { threadId: this.#client.threadId, lastSequence: this.#seq } };
      }
      case "thread/list": {
        const params = validateThreadListParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        const limit = params.value.limit ?? 50;
        if (!this.#options.listThreads) {
          return { jsonrpc: "2.0", id, result: { threads: [], truncated: false } };
        }
        const threads = await this.#options.listThreads(Math.min(limit, appServerLimits.maxListedThreads));
        return { jsonrpc: "2.0", id, result: { threads: threads.slice(0, appServerLimits.maxListedThreads), truncated: threads.length > appServerLimits.maxListedThreads } };
      }
      case "thread/read": {
        const params = validateEmptyParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        this.#needsResync = false;
        return { jsonrpc: "2.0", id, result: snapshotFor(this.#client.snapshot(), this.#client.threadId, this.#seq) };
      }
      case "turn/start": {
        const params = validateTurnStartParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        if (this.#running()) {
          return { jsonrpc: "2.0", id, error: applicationError(appServerErrorCodes.turnInProgress, "A Turn is already running") };
        }
        const client = this.#client;
        const images = params.value.images.map((content) => Object.freeze({ content }));
        if (images.length > 0) {
          if (!client.modelCapabilities.imageInput) {
            return { jsonrpc: "2.0", id, error: applicationError(appServerErrorCodes.imageInputNotSupported, "The selected model does not accept images") };
          }
          try {
            // Encoding is validated with the protocol; structure is validated
            // here so a non-image payload is rejected before a Turn exists.
            copyImageInputs(images);
          } catch {
            return { jsonrpc: "2.0", id, error: invalidParams("images must be static PNG, JPEG or WebP within limits") };
          }
        }
        void client.runTurn(params.value.prompt, images.length > 0 ? { images } : {}).catch((error: unknown) => {
          this.#diagnostic(`app-server Turn failed: ${error instanceof Error ? error.message : String(error)}`);
        });
        return { jsonrpc: "2.0", id, result: { threadId: client.threadId, accepted: true } };
      }
      case "turn/interrupt": {
        const params = validateEmptyParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        if (!this.#running()) return { jsonrpc: "2.0", id, result: { status: "idle" } };
        await this.#client.interrupt("user");
        return { jsonrpc: "2.0", id, result: { status: "interrupt_requested" } };
      }
      case "approval/respond": {
        const params = validateApprovalRespondParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        const current = this.#options.approval?.current();
        if (!current || current.approvalId !== params.value.approvalId) {
          return { jsonrpc: "2.0", id, error: applicationError(appServerErrorCodes.approvalNotFound, "No matching pending approval") };
        }
        const resolved = this.#options.approval?.respond(params.value.decision) ?? false;
        return { jsonrpc: "2.0", id, result: { resolved } };
      }
      case "config/read": {
        const params = validateEmptyParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        return {
          jsonrpc: "2.0",
          id,
          result: {
            configRevision: this.#client.configRevision,
            modelName: this.#client.modelName,
            protocol: { protocol: appServerProtocol, revision: appServerRevision },
          },
        };
      }
      case "model/list": {
        const params = validateEmptyParams(request.params);
        if (!params.ok) return { jsonrpc: "2.0", id, error: invalidParams(params.error) };
        return { jsonrpc: "2.0", id, result: { models: [{ name: this.#client.modelName }] } };
      }
      case "shutdown": {
        this.#shutdown = true;
        return { jsonrpc: "2.0", id, result: { status: "shutdown" } };
      }
      default:
        return { jsonrpc: "2.0", id, error: methodNotFound(method) };
    }
  }

  async #switchThread(threadId: ThreadId): Promise<void> {
    const previous = this.#client;
    const next = await this.#options.openThread(threadId);
    this.#unsubscribeClient?.();
    this.#unsubscribeClient = null;
    this.#client = next;
    this.#bind();
    await previous.close().catch(() => undefined);
    this.#publish(threadStartedNotification(this.#nextSeq(), next.threadId));
  }

  #bind(): void {
    const client = this.#client;
    const offEvent = client.onEvent((event) => this.#publishEvent(event));
    const offDelta = client.onDelta((delta) => {
      this.#publish(projectStreamDeltaToNotification(delta, this.#nextSeq(), client.threadId));
    });
    this.#unsubscribeClient = () => {
      offEvent();
      offDelta();
    };
  }

  #subscribeApprovals(): void {
    if (!this.#options.approval) return;
    this.#unsubscribeApproval = this.#options.approval.onChange(() => this.#publishApproval());
  }

  #publishEvent(event: PublicDraftEvent): void {
    if (this.#needsResync) return;
    const notification = projectDraftEventToNotification(event, this.#nextSeq(), this.#client.threadId);
    if (notification) this.#publish(notification);
  }

  #publishApproval(): void {
    const current = this.#options.approval?.current() ?? null;
    if (!current) {
      this.#lastApprovalId = null;
      return;
    }
    if (current.approvalId === this.#lastApprovalId) return;
    this.#lastApprovalId = current.approvalId;
    this.#publish(approvalRequestedNotification(current, this.#nextSeq(), this.#client.threadId));
  }

  #publish(notification: AppServerNotification): void {
    if (this.#needsResync) return;
    const accepted = this.#writer.write({ jsonrpc: "2.0", method: notification.method, params: notification.params });
    if (accepted) return;
    this.#needsResync = true;
    this.#writer.writeFault({
      jsonrpc: "2.0",
      method: "fault",
      params: { seq: this.#nextSeq(), threadId: this.#client.threadId, code: appServerErrorCodes.backpressureOverflow, resyncRequired: true },
    });
  }

  #respond(response: JsonRpcResponse): void {
    this.#writer.write(response);
  }

  #running(): boolean {
    const turn = this.#client.snapshot()?.turns.at(-1);
    return turn ? activeStatuses.has(turn.status) : false;
  }

  #nextSeq(): number {
    this.#seq += 1;
    return this.#seq;
  }

  #diagnostic(message: string): void {
    this.#options.stderr?.write(`${message}\n`);
  }
}

type JsonRpcMessage =
  | { readonly kind: "request"; readonly request: JsonRpcRequest }
  | { readonly kind: "notification" };

function asMessage(value: unknown): JsonRpcMessage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record["jsonrpc"] !== "2.0") return null;
  if (typeof record["method"] !== "string" || record["method"].length === 0) return null;
  const id = record["id"];
  if (id === undefined) return { kind: "notification" };
  if (id !== null && typeof id !== "string" && typeof id !== "number") return null;
  return {
    kind: "request",
    request: { jsonrpc: "2.0", id, method: record["method"], ...(record["params"] === undefined ? {} : { params: record["params"] }) },
  };
}

/** Echoes a valid request id so a malformed envelope is still correlatable. */
function extractId(value: unknown): string | number | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const id = (value as Record<string, unknown>)["id"];
  return typeof id === "string" || typeof id === "number" ? id : null;
}

export function snapshotFor(state: ThreadState | null, threadId: string, lastSequence: number) {
  if (!state) return { threadId, lastSequence, turns: [], items: [] };
  // The latest step of a Turn carries the request that produced its current
  // context; older steps are history, not the Turn's standing numbers.
  const usageByTurn = new Map<string, NonNullable<(typeof state.samplingSteps)[number]["usage"]>>();
  for (const step of state.samplingSteps) {
    if (step.usage) usageByTurn.set(step.turnId, step.usage);
  }
  const turns = state.turns.slice(-appServerLimits.maxSnapshotTurns).map((turn) => {
    const usage = usageByTurn.get(turn.id);
    return {
      turnId: turn.id,
      status: turn.status,
      // Omitted entirely when the provider reported nothing, so a client can
      // distinguish "unknown" from zero.
      ...(usage ? { usage } : {}),
    };
  });
  const items: Array<Record<string, unknown>> = [];
  for (const item of state.modelItems) {
    if (items.length >= appServerLimits.maxSnapshotItems) break;
    if (item.type === "user_message") {
      items.push({ itemId: item.id, itemType: "user_message", turnId: item.turnId, textHash: null });
    } else if (item.type === "tool_call") {
      items.push({ itemId: item.id, itemType: "tool_call", callId: item.callId, callIndex: item.callIndex, name: item.name, argumentsHash: item.argumentsHash });
    } else if (item.type === "tool_output") {
      items.push({ itemId: item.id, itemType: "tool_output", callId: item.callId, callIndex: item.callIndex, status: item.status, outputHash: item.outputHash });
    }
  }
  for (const item of state.agentItems) {
    if (items.length >= appServerLimits.maxSnapshotItems) break;
    items.push({ itemId: item.id, itemType: item.type, turnId: item.turnId, textHash: null });
  }
  return { threadId, lastSequence, turns, items };
}

function defaultThreadId(): string {
  return `thread-app-server-${process.pid}-${Date.now()}`;
}
