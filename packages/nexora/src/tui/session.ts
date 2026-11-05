import type { AgentClient } from "../application/client/agent-client.js";
import type { AgentStreamDelta } from "../application/agent/stream-delta.js";
import { copyImageInputs } from "../application/agent/image-input.js";
import { ImageFileError, readImageFiles } from "../adapters/images/node-image-file-reader.js";
import type { PublicDraftEvent } from "../application/projection/public-draft-events.js";
import { threadId as brandedThreadId, type ThreadId, type TurnStatus } from "../domain/model.js";
import { ModelProviderError } from "../ports/model-provider.js";
import { InProcessTransport } from "../transports/in-process/in-process-transport.js";
import type { TuiApprovalController, TuiApprovalRequest } from "./approval-controller.js";
import type { ThreadCatalog, TuiThreadSummary } from "./catalog.js";
import { buildUsageView, type TuiUsageView } from "./status.js";
import { buildTranscript, type TuiEntry } from "./transcript.js";

export type TuiTurnStatus = TurnStatus | "idle";

export interface TuiSessionView {
  readonly threadId: string;
  readonly status: TuiTurnStatus;
  readonly running: boolean;
  readonly entries: readonly TuiEntry[];
  readonly notice: string | null;
  readonly approval: TuiApprovalRequest | null;
  readonly picker: TuiPickerState | null;
  readonly projection: boolean;
  readonly durabilityVerified: boolean;
  readonly durabilityTier: "none" | "process-crash" | "os-crash";
  readonly usage: TuiUsageView;
  /** Display names of the images that the next Turn will send. */
  readonly attachments: readonly string[];
}

export interface TuiPickerState {
  readonly items: readonly TuiThreadSummary[];
  readonly index: number;
}

/**
 * Coalesces advisory delta refreshes into frames. Durable notifications never
 * go through this path: they flush immediately.
 */
export interface TuiDeltaScheduler {
  schedule(flush: () => void): void;
  cancel(): void;
}

export interface TuiSessionOptions {
  /** Whether the SQLite projection opened; the TUI only reports it. */
  readonly projection: boolean;
  /** Approval bridge; without it risky tools are denied by the resolver. */
  readonly approval?: TuiApprovalController;
  /** Source for the resume picker; without it the picker is unavailable. */
  readonly catalog?: ThreadCatalog;
  /** Opens another Thread; required to resume. */
  readonly openThread?: (threadId: ThreadId) => Promise<AgentClient>;
  /** One repaint per interval while tokens stream; defaults to 16 ms. */
  readonly notifyIntervalMs?: number;
  /** Test seam: replaces the timer used for delta coalescing. */
  readonly deltaScheduler?: TuiDeltaScheduler;
  readonly maxEntries?: number;
  readonly maxTextChars?: number;
  /** Test seam: replaces bounded file reads for `/attach`. */
  readonly readImages?: (paths: readonly string[]) => readonly { readonly content: Uint8Array }[];
}

const maxAttachmentNameChars = 64;

function defaultReadImages(paths: readonly string[]): readonly { readonly content: Uint8Array }[] {
  const read = readImageFiles(paths, { cwd: process.cwd() });
  // Attaching validates structure as well as bounds, so an unsupported file is
  // refused in the composer instead of failing the Turn after it is queued.
  copyImageInputs(read);
  return read.map((file) => ({ content: file.content }));
}

function attachmentName(filePath: string): string {
  const base = filePath.split(/[\\/]/).filter((part) => part.length > 0).at(-1) ?? filePath;
  return base.length > maxAttachmentNameChars ? `${base.slice(0, maxAttachmentNameChars - 1)}…` : base;
}

function attachmentFailureNotice(error: unknown): string {
  if (error instanceof ImageFileError) {
    if (error.code === "image_file_count_exceeded") return "At most 4 images per Turn";
    if (error.code === "image_file_too_large" || error.code === "image_file_total_bytes_exceeded") {
      return "Images exceed the per-Turn size limit";
    }
    if (error.code === "image_file_empty" || error.code === "image_file_changed") return "Image could not be read";
  }
  if (error instanceof ModelProviderError) {
    const code = "code" in error.failure ? error.failure.code : "";
    if (code === "image_bytes_exceeded" || code === "image_request_limits_exceeded") return "Images exceed the per-Turn size limit";
    if (code === "image_count_exceeded") return "At most 4 images per Turn";
    if (code === "image_dimensions_exceeded") return "Image dimensions are too large";
    return "Only static PNG, JPEG or WebP images are supported";
  }
  return "Image could not be read";
}

function turnFailureNotice(error: unknown): string {
  if (error instanceof ModelProviderError) {
    const code = "code" in error.failure ? error.failure.code : "";
    if (code === "image_input_not_supported") return "The selected model does not accept images";
    if (code === "image_storage_not_supported") return "This Thread cannot store images";
    if (code === "image_request_limits_exceeded" || code === "image_bytes_exceeded") return "Images exceed the per-Turn size limit";
    if (code === "image_count_exceeded") return "At most 4 images per Turn";
    if (typeof code === "string" && code.startsWith("image_")) return "Images could not be attached";
  }
  return "Turn failed before it could be persisted";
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
const defaultNotifyIntervalMs = 16;

function createTimerScheduler(intervalMs: number): TuiDeltaScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(flush) {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, intervalMs);
      timer.unref?.();
    },
    cancel() {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    },
  };
}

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
  #client: AgentClient;
  #transport: InProcessTransport;
  readonly #options: TuiSessionOptions;
  readonly #listeners = new Set<() => void>();
  readonly #partials = new Map<string, PartialEntry>();
  #notice: string | null = null;
  #closed = false;
  #pump: Promise<void> | null = null;
  #deltaUnsubscribe: (() => void) | null = null;
  #approvalUnsubscribe: (() => void) | null = null;
  #picker: TuiPickerState | null = null;
  readonly #deltaScheduler: TuiDeltaScheduler;
  #flushPending = false;
  readonly #readImages: (paths: readonly string[]) => readonly { readonly content: Uint8Array }[];
  #attachmentPaths: readonly string[] = [];
  #attachments: readonly { readonly name: string; readonly content: Uint8Array }[] = [];

  constructor(client: AgentClient, options: TuiSessionOptions) {
    this.#client = client;
    this.#transport = new InProcessTransport(client);
    this.#options = options;
    this.#readImages = options.readImages ?? defaultReadImages;
    this.#deltaScheduler = options.deltaScheduler ?? createTimerScheduler(options.notifyIntervalMs ?? defaultNotifyIntervalMs);
    this.#approvalUnsubscribe = this.#options.approval?.onChange(() => this.#notify()) ?? null;
    this.#bindTransport();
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
      picker: this.#picker,
      projection: this.#options.projection,
      durabilityVerified: durability.tier === "os-crash",
      durabilityTier: durability.tier,
      usage: buildUsageView(state, this.#client.contextWindow, this.#client.modelName),
      attachments: this.#attachments.map((attachment) => attachment.name),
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
    const images = this.#attachments.map((attachment) => ({ content: attachment.content }));
    if (text.length === 0 && images.length === 0) return;
    this.#notice = null;
    this.#notify();
    try {
      const result = await this.#transport.runTurn(text, images.length > 0 ? { images } : {});
      if (result.status === "failed") {
        this.#notice = `Turn failed: ${result.failure?.code ?? "unknown"}`;
      } else if (result.status === "recoverable") {
        this.#notice = "Turn is recoverable; rerun 'nexora thread resume'";
      }
    } catch (error) {
      this.#notice = turnFailureNotice(error);
    } finally {
      this.#attachments = [];
      this.#attachmentPaths = [];
      this.#notify();
    }
  }

  /**
   * Attaches caller-named images for the next Turn. The whole set is re-read on
   * every call so the aggregate count and byte budget stay enforced.
   */
  attachImages(paths: readonly string[]): boolean {
    if (this.#closed) return false;
    if (this.view().running) {
      this.#notice = "Interrupt the Turn before attaching images";
      this.#notify();
      return false;
    }
    if (!this.#client.modelCapabilities.imageInput) {
      this.#notice = "The selected model does not accept images";
      this.#notify();
      return false;
    }
    const next = [...this.#attachmentPaths, ...paths];
    try {
      const images = this.#readImages(next);
      this.#attachmentPaths = next;
      this.#attachments = images.map((image, index) => ({
        name: attachmentName(next[index] ?? "image"),
        content: image.content,
      }));
      this.#notice = null;
      this.#notify();
      return true;
    } catch (error) {
      this.#notice = attachmentFailureNotice(error);
      this.#notify();
      return false;
    }
  }

  detachImages(): void {
    if (this.#closed) return;
    this.#attachmentPaths = [];
    this.#attachments = [];
    this.#notice = null;
    this.#notify();
  }

  approve(): boolean {
    return this.#options.approval?.respond("approved") ?? false;
  }

  deny(): boolean {
    return this.#options.approval?.respond("denied") ?? false;
  }

  /** Loads the resume picker rows; refuses while a Turn is running. */
  async openPicker(): Promise<void> {
    if (this.#closed) return;
    if (this.view().running) {
      this.#notice = "Interrupt the Turn before resuming another Thread";
      this.#notify();
      return;
    }
    const catalog = this.#options.catalog;
    if (!catalog) {
      this.#notice = "Thread listing is unavailable";
      this.#notify();
      return;
    }
    try {
      const items = await catalog.list();
      this.#picker = { items, index: 0 };
      this.#notice = items.length === 0 ? "No Threads to resume" : null;
    } catch {
      this.#notice = "Thread listing failed";
    }
    this.#notify();
  }

  movePicker(delta: number): boolean {
    const picker = this.#picker;
    if (!picker || picker.items.length === 0) return false;
    const index = Math.min(Math.max(picker.index + delta, 0), picker.items.length - 1);
    this.#picker = { items: picker.items, index };
    this.#notify();
    return true;
  }

  closePicker(): void {
    if (!this.#picker) return;
    this.#picker = null;
    this.#notify();
  }

  async confirmPicker(): Promise<boolean> {
    const picker = this.#picker;
    const item = picker?.items[picker.index];
    if (!item) return false;
    return this.resume(item.threadId);
  }

  /** Switches the session to another Thread without losing the surface. */
  async resume(threadId: ThreadId): Promise<boolean> {
    if (this.#closed) return false;
    const openThread = this.#options.openThread;
    if (!openThread) {
      this.#notice = "Resuming is unavailable";
      this.#notify();
      return false;
    }
    if (this.view().running) {
      this.#notice = "Interrupt the Turn before resuming another Thread";
      this.#notify();
      return false;
    }
    if (threadId === this.#client.threadId) {
      this.#picker = null;
      this.#notice = null;
      this.#notify();
      return true;
    }
    let next: AgentClient;
    try {
      next = await openThread(brandedThreadId(threadId));
    } catch {
      this.#notice = "Could not open that Thread";
      this.#notify();
      return false;
    }
    await this.#detachTransport();
    this.#client = next;
    this.#transport = new InProcessTransport(next);
    this.#bindTransport();
    this.#picker = null;
    this.#notice = null;
    this.#notify();
    return true;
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
    this.#deltaScheduler.cancel();
    this.#listeners.clear();
    this.#deltaUnsubscribe?.();
    this.#deltaUnsubscribe = null;
    this.#approvalUnsubscribe?.();
    this.#approvalUnsubscribe = null;
    this.#options.approval?.cancel("tui_closed");
    this.#picker = null;
    await this.#detachTransport();
  }

  #bindTransport(): void {
    this.#deltaUnsubscribe = this.#transport.onDelta((delta) => this.#applyDelta(delta));
    this.#pump = this.#consume();
  }

  async #detachTransport(): Promise<void> {
    this.#deltaUnsubscribe?.();
    this.#deltaUnsubscribe = null;
    await this.#transport.close();
    await this.#pump?.catch(() => undefined);
    this.#pump = null;
    this.#partials.clear();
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
    this.#scheduleNotify();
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

  /**
   * Durable observations repaint immediately: a terminal frame must never wait
   * for the next delta interval.
   */
  #notify(): void {
    if (this.#closed) return;
    this.#flushPending = false;
    this.#deltaScheduler.cancel();
    this.#emit();
  }

  /** At most one repaint per interval while tokens stream. */
  #scheduleNotify(): void {
    if (this.#closed || this.#flushPending) return;
    this.#flushPending = true;
    this.#deltaScheduler.schedule(() => {
      this.#flushPending = false;
      this.#emit();
    });
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // Render observers are advisory.
      }
    }
  }
}
