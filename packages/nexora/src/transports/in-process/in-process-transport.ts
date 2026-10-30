import type { AgentClient, AgentClientTurnOptions, AgentClientTurnResult } from "../../application/client/agent-client.js";
import type { PublicDraftEvent } from "../../application/projection/public-draft-events.js";
import type { TurnInterruptionReason } from "../../domain/model.js";

export type TransportFaultCode = "backpressure_overflow";

/**
 * A surface-facing delivery. Every `event` is derived from a durable commit;
 * `sequence` is gap-free and starts at 1 for each transport instance.
 */
export type TransportEvent =
  | { readonly kind: "event"; readonly sequence: number; readonly event: PublicDraftEvent }
  | {
      readonly kind: "fault";
      readonly sequence: number;
      readonly code: TransportFaultCode;
      readonly resyncRequired: true;
    };

export interface InProcessTransportOptions {
  /** Maximum durable events buffered for a slow consumer before the stream faults. */
  readonly maxBufferedEvents?: number;
}

const defaultMaxBufferedEvents = 256;

/**
 * In-process transport between a product surface and one AgentClient.
 *
 * Durable events are buffered up to a hard limit. A consumer that falls
 * behind past the limit gets an explicit `fault` event and the stream ends;
 * the surface must resync from storage instead of assuming the stream was
 * complete. Nothing is dropped silently and nothing is reordered.
 */
export class InProcessTransport {
  readonly #client: AgentClient;
  readonly #maxBufferedEvents: number;
  readonly #buffer: TransportEvent[] = [];
  readonly #unsubscribe: () => void;
  #sequence = 0;
  #waiter: (() => void) | null = null;
  #faulted: TransportFaultCode | null = null;
  #ended = false;
  #consuming = false;
  #closed = false;

  constructor(client: AgentClient, options: InProcessTransportOptions = {}) {
    const maxBufferedEvents = options.maxBufferedEvents ?? defaultMaxBufferedEvents;
    if (!Number.isSafeInteger(maxBufferedEvents) || maxBufferedEvents < 1) {
      throw new TypeError("maxBufferedEvents must be a positive integer");
    }
    this.#client = client;
    this.#maxBufferedEvents = maxBufferedEvents;
    this.#unsubscribe = client.onEvent((event) => this.#push(event));
  }

  get threadId(): AgentClient["threadId"] {
    return this.#client.threadId;
  }

  get durability(): AgentClient["durability"] {
    return this.#client.durability;
  }

  /** Single consumer; a second concurrent `events()` call throws. */
  events(): AsyncIterable<TransportEvent> {
    if (this.#consuming) {
      throw new Error("InProcessTransport supports a single event consumer");
    }
    this.#consuming = true;
    const transport = this;
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for (;;) {
            const next = await transport.#take();
            if (next === null) return;
            yield next;
          }
        } finally {
          transport.#consuming = false;
        }
      },
    };
  }

  runTurn(prompt: string, options: AgentClientTurnOptions = {}): Promise<AgentClientTurnResult> {
    return this.#client.runTurn(prompt, options);
  }

  interrupt(reason?: TurnInterruptionReason): Promise<void> {
    return this.#client.interrupt(reason);
  }

  /**
   * Stops accepting events, ends the stream after buffered deliveries, and
   * closes the AgentClient (actor, journal lock, projection).
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribe();
    this.#ended = true;
    this.#wake();
    await this.#client.close();
  }

  #push(event: PublicDraftEvent): void {
    if (this.#ended || this.#faulted) {
      return;
    }
    if (this.#buffer.length >= this.#maxBufferedEvents) {
      this.#faulted = "backpressure_overflow";
      this.#wake();
      return;
    }
    this.#sequence += 1;
    this.#buffer.push({ kind: "event", sequence: this.#sequence, event });
    this.#wake();
  }

  async #take(): Promise<TransportEvent | null> {
    for (;;) {
      const buffered = this.#buffer.shift();
      if (buffered) return buffered;
      if (this.#faulted) {
        const code = this.#faulted;
        this.#faulted = null;
        this.#ended = true;
        this.#sequence += 1;
        return { kind: "fault", sequence: this.#sequence, code, resyncRequired: true };
      }
      if (this.#ended) return null;
      await new Promise<void>((resolve) => {
        this.#waiter = resolve;
      });
    }
  }

  #wake(): void {
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.();
  }
}
