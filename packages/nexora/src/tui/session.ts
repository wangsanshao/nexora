import type { AgentClient } from "../application/client/agent-client.js";
import type { TurnStatus } from "../domain/model.js";
import { InProcessTransport } from "../transports/in-process/in-process-transport.js";
import { buildTranscript, type TuiEntry } from "./transcript.js";

export type TuiTurnStatus = TurnStatus | "idle";

export interface TuiSessionView {
  readonly threadId: string;
  readonly status: TuiTurnStatus;
  readonly running: boolean;
  readonly entries: readonly TuiEntry[];
  readonly notice: string | null;
  readonly projection: boolean;
  readonly durabilityVerified: boolean;
}

export interface TuiSessionOptions {
  /** Whether the SQLite projection opened; the TUI only reports it. */
  readonly projection: boolean;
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
  #notice: string | null = null;
  #closed = false;
  #pump: Promise<void> | null = null;

  constructor(client: AgentClient, options: TuiSessionOptions) {
    this.#client = client;
    this.#transport = new InProcessTransport(client);
    this.#options = options;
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
      entries: buildTranscript(state, {
        ...(this.#options.maxEntries === undefined ? {} : { maxEntries: this.#options.maxEntries }),
        ...(this.#options.maxTextChars === undefined ? {} : { maxTextChars: this.#options.maxTextChars }),
      }),
      notice: this.#notice,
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
    await this.#transport.close();
    await this.#pump?.catch(() => undefined);
  }

  async #consume(): Promise<void> {
    for await (const item of this.#transport.events()) {
      if (item.kind === "fault") {
        this.#notice = "Event stream faulted; transcript may be stale until the next Turn";
      }
      this.#notify();
    }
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
