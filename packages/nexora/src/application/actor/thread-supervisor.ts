import type { ThreadId } from "../../domain/model.js";
import {
  ThreadActorInternalCommandError,
  type CommittedCommandResult,
  type ThreadActor,
} from "./thread-actor.js";
import {
  isSamplingStepLifecycleCommand,
  type ThreadCommandSubmission,
} from "./thread-command.js";

export type ThreadSupervisorRuntimeState = "running" | "stopping" | "stopped" | "faulted";

export interface ThreadSupervisorOptions {
  readonly maxLoadedThreads: number;
  readonly createActor: (threadId: ThreadId) => ThreadActor;
}

export class ThreadSupervisorCapacityError extends Error {
  constructor() {
    super("ThreadSupervisor loaded Thread capacity is full");
    this.name = "ThreadSupervisorCapacityError";
  }
}

export class ThreadSupervisorStoppedError extends Error {
  constructor() {
    super("ThreadSupervisor is not accepting work");
    this.name = "ThreadSupervisorStoppedError";
  }
}

export class ThreadSupervisorThreadBusyError extends Error {
  constructor(threadId: ThreadId) {
    super(`ThreadActor is running and cannot be unloaded: ${threadId}`);
    this.name = "ThreadSupervisorThreadBusyError";
  }
}

interface ThreadActorEntry {
  readonly actor: ThreadActor;
  readonly started: Promise<ThreadActor>;
}

export class ThreadSupervisor {
  readonly #maxLoadedThreads: number;
  readonly #createActor: (threadId: ThreadId) => ThreadActor;
  readonly #entries = new Map<ThreadId, ThreadActorEntry>();
  #runtimeState: ThreadSupervisorRuntimeState = "running";
  #stopPromise: Promise<void> | null = null;

  constructor(options: ThreadSupervisorOptions) {
    if (!Number.isSafeInteger(options.maxLoadedThreads) || options.maxLoadedThreads <= 0) {
      throw new RangeError("maxLoadedThreads must be a positive safe integer");
    }
    this.#maxLoadedThreads = options.maxLoadedThreads;
    this.#createActor = options.createActor;
  }

  get runtimeState(): ThreadSupervisorRuntimeState {
    return this.#runtimeState;
  }

  get loadedThreadCount(): number {
    return this.#entries.size;
  }

  get(threadId: ThreadId): ThreadActor | null {
    return this.#entries.get(threadId)?.actor ?? null;
  }

  load(threadId: ThreadId): Promise<ThreadActor> {
    if (this.#runtimeState !== "running") {
      return Promise.reject(new ThreadSupervisorStoppedError());
    }
    const existing = this.#entries.get(threadId);
    if (existing) {
      return existing.started;
    }
    if (this.#entries.size === this.#maxLoadedThreads) {
      return Promise.reject(new ThreadSupervisorCapacityError());
    }

    const actor = this.#createActor(threadId);
    const started = actor.start().then(() => actor);
    this.#entries.set(threadId, { actor, started });
    return started;
  }

  async submit(
    threadId: ThreadId,
    submission: ThreadCommandSubmission,
  ): Promise<CommittedCommandResult> {
    if (isSamplingStepLifecycleCommand(submission.command)) {
      throw new ThreadActorInternalCommandError(submission.command.type);
    }
    const actor = await this.load(threadId);
    return actor.submit(submission);
  }

  async unload(threadId: ThreadId): Promise<void> {
    const entry = this.#entries.get(threadId);
    if (!entry) {
      return;
    }
    try {
      await entry.started;
    } catch {
      if (this.#entries.get(threadId) === entry) {
        this.#entries.delete(threadId);
      }
      return;
    }
    if (this.#entries.get(threadId) !== entry) {
      return;
    }
    if (entry.actor.runtimeState === "running") {
      throw new ThreadSupervisorThreadBusyError(threadId);
    }
    await entry.actor.stop();
    if (this.#entries.get(threadId) === entry) {
      this.#entries.delete(threadId);
    }
  }

  async restartFaulted(threadId: ThreadId): Promise<ThreadActor> {
    const entry = this.#entries.get(threadId);
    if (!entry || entry.actor.runtimeState !== "faulted") {
      throw new Error(`ThreadActor is not faulted: ${threadId}`);
    }
    this.#entries.delete(threadId);
    return this.load(threadId);
  }

  stop(): Promise<void> {
    if (!this.#stopPromise) {
      this.#stopPromise = this.#stop();
    }
    return this.#stopPromise;
  }

  abort(cause: unknown = new Error("ThreadSupervisor aborted")): void {
    if (this.#runtimeState === "stopped" || this.#runtimeState === "faulted") {
      return;
    }
    this.#runtimeState = "faulted";
    for (const { actor } of this.#entries.values()) {
      actor.abort(cause);
    }
  }

  async #stop(): Promise<void> {
    if (this.#runtimeState === "stopped" || this.#runtimeState === "faulted") {
      return;
    }
    this.#runtimeState = "stopping";
    try {
      await Promise.all(Array.from(this.#entries.values(), ({ actor }) => actor.stop()));
    } catch (error) {
      if (this.runtimeState !== "faulted") {
        throw error;
      }
    }
    if (this.#runtimeState === "stopping") {
      this.#runtimeState = "stopped";
    }
  }
}
