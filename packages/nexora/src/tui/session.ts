import type { AgentClient } from "../application/client/agent-client.js";
import type { AgentStreamDelta } from "../application/agent/stream-delta.js";
import type { PublicDraftEvent } from "../application/projection/public-draft-events.js";
import type { TurnStatus } from "../domain/model.js";
import { InProcessTransport } from "../transports/in-process/in-process-transport.js";
import type { TuiApprovalController, TuiApprovalRequest } from "./approval-controller.js";
import { buildTranscript, type TuiEntry } from "./transcript.js";

export type TuiTurnStatus = TurnStatus | "idle";

export interface TuiSessionView {
  readonly threadId: string;
  readonly status: TuiTurnStatus;
  readonly running: boolean;
  readonly entries: readonly TuiEntry[];
  readonly notice: string | null;
  readonly approval: TuiApprovalRequest | null;
  readonly projection: boolean;
  readonly durabilityVerified: boolean;
}

export interface TuiSessionOptions {
  /** Whether the SQLite projection opened; the TUI only reports it. */
  readonly projection: boolean;
  /** Approval bridge; without it risky tools are denied by the resolver. */
  readonly approval?: TuiApprovalController;
  readonly maxEntries?: number;
  readonly maxTextChars?: number;
}

const activeStatuses: ReadonlySet<TurnStatus> = new Set<TurnStatus>([
  "queued",
  "preparing",
  "sampling",
  "executingTools",
  "awaitingApproval",
  "compacting",
]);

const maxPartialChars = 8_000;
const maxPartials = 8;

interface PartialEntry {
  readonly turnId: string;
  readonly kind: "text" | "reasoning";
  text: string;
}

/**
 * Surface controller for the TUI: owns the transport, turns transport
 * notifications into view refreshes, and derives the transcript from the
 * authoritative Thread snapshot instead of from protocol payloads.
 */
export class TuiSession {
  readonly #client: AgentClient;
  readonly #transport: InProcessTransport;
  readonly #options: TuiSessionOptions;
  readonly #listeners = new Set<() => void>();
  readonly #partials = new Map<string, PartialEntry>();
  #notice: string | null = null;
  #closed = false;
  #pump: Promise<void> | null = null;
  #deltaUnsubscribe: (() => void) | null = null;
  #approvalUnsubscribe: (() => void) | null = null;

  constructor(client: AgentClient, options: TuiSessionOptions) {
    this.#client = client;
    this.#transport = new InProcessTransport(client);
    this.#options = options;
    this.#deltaUnsubscribe = this.#transport.onDelta((delta) => this.#applyDelta(delta));
    this.#approvalUnsubscribe = this.#options.approval?.onChange(() => this.#notify()) ?? null;
    this.#pump = this.#consume();
  }

  get threadId(): string {
    return this.#client.threadId;
  }

  view(): TuiSessionView {
    const state = this.#client.snapshot();
    const turn = state?.turns.at(-1) ?? null;
    const status: TuiTurnStatus = turn?.status ?? "idle";
    const durability = this.#client.durability;
    return {
      threadId: this.#client.threadId,
      status,
      running: turn ? activeStatuses.has(turn.status) : false,
      entries: [
        ...buildTranscript(state, {
          ...(this.#options.maxEntries === undefined ? {} : { maxEntries: this.#options.maxEntries }),
          ...(this.#options.maxTextChars === undefined ? {} : { maxTextChars: this.#options.maxTextChars }),
        }),
        ...this.#partialEntries(),
      ],
      notice: this.#notice,
      approval: this.#options.approval?.current() ?? null,
      projection: this.#options.projection,
      durabilityVerified: durability.verified,
    };
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async submit(text: string): Promise<void> {
    if (this.#closed) return;
    if (this.view().running) {
      this.#notice = "A Turn is already running";
      this.#notify();
      return;
    }
    this.#notice = null;
    this.#notify();
    try {
      const result = await this.#transport.runTurn(text);
      if (result.status === "failed") {
        this.#notice = `Turn failed: ${result.failure?.code ?? "unknown"}`;
      } else if (result.status === "recoverable") {
        this.#notice = "Turn is recoverable; rerun 'nexora thread resume'";
      }
    } catch {
      this.#notice = "Turn failed before it could be persisted";
    } finally {
      this.#notify();
    }
  }

  approve(): boolean {
    return this.#options.approval?.respond("approved") ?? false;
  }

  deny(): boolean {
    return this.#options.approval?.respond("denied") ?? false;
  }

  async interrupt(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#transport.interrupt();
    } catch {
      this.#notice = "Interrupt could not be delivered";
    } finally {
      this.#notify();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    this.#deltaUnsubscribe?.();
    this.#deltaUnsubscribe = null;
    this.#approvalUnsubscribe?.();
    this.#approvalUnsubscribe = null;
    this.#options.approval?.cancel("tui_closed");
    this.#partials.clear();
    await this.#transport.close();
    await this.#pump?.catch(() => undefined);
  }

  async #consume(): Promise<void> {
    for await (const item of this.#transport.events()) {
      if (item.kind === "fault") {
        this.#notice = "Event stream faulted; transcript may be stale until the next Turn";
      } else {
        this.#prunePartials(item.event);
      }
      this.#notify();
    }
  }

  #applyDelta(delta: AgentStreamDelta): void {
    const key = `${delta.turnId}|${delta.stepId}|${delta.providerItemId}`;
    const existing = this.#partials.get(key);
    if (!existing && this.#partials.size >= maxPartials) {
      const oldest = this.#partials.keys().next().value;
      if (oldest !== undefined) this.#partials.delete(oldest);
    }
    const text = `${existing?.text ?? ""}${delta.delta}`;
    this.#partials.set(key, {
      turnId: delta.turnId,
      kind: delta.kind,
      text: text.length > maxPartialChars ? `${text.slice(0, maxPartialChars)}…` : text,
    });
    this.#notify();
  }

  /**
   * Durable items win over stream text: drop the partial as soon as the
   * committed counterpart (or the Turn terminal) is observed.
   */
  #prunePartials(event: PublicDraftEvent): void {
    if (event.type === "model_item" && event.textHash !== undefined) {
      const kind = event.itemType === "agentMessage" ? "text" : event.itemType === "reasoningSummary" ? "reasoning" : null;
      if (!kind) return;
      this.#dropPartials((partial, key) => partial.turnId === event.turnId && partial.kind === kind && key.startsWith(`${event.turnId}|`));
      return;
    }
    if (event.type === "turn" && (event.status === "turn.completed" || event.status === "turn.failed" || event.status === "turn.interrupted" || event.status === "turn.recoverable")) {
      this.#dropPartials((partial) => partial.turnId === event.turnId);
    }
  }

  #dropPartials(predicate: (partial: PartialEntry, key: string) => boolean): void {
    for (const [key, partial] of this.#partials) {
      if (predicate(partial, key)) this.#partials.delete(key);
    }
  }

  #partialEntries(): readonly TuiEntry[] {
    const entries: TuiEntry[] = [];
    for (const [key, partial] of this.#partials) {
      if (partial.text.length === 0) continue;
      const kind = partial.kind === "text" ? "agent" : "reasoning";
      entries.push({ id: `pending:${key}`, kind, title: kind, text: partial.text, pending: true });
    }
    return entries;
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // Render observers are advisory.
      }
    }
  }
}
