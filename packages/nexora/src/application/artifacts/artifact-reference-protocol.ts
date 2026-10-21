import type { ArtifactReference, ArtifactStore } from "../../ports/artifact-store.js";
import type { ActivityRef, CommandId, CorrelationId, ThreadId } from "../../domain/model.js";
import type { CommittedCommandResult } from "../actor/thread-actor.js";
import type { ThreadCommandSubmission } from "../actor/thread-command.js";

export interface ArtifactReferenceCommandSink {
  submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult>;
}

export interface ArtifactReferenceProtocolOptions {
  readonly artifactStore: Pick<ArtifactStore, "put" | "verify">;
  readonly actor: ArtifactReferenceCommandSink;
}

export interface CommitArtifactReferenceInput {
  readonly threadId: ThreadId;
  readonly content: Uint8Array;
  readonly commandId: CommandId;
  readonly correlationId: CorrelationId;
  readonly causationId?: ActivityRef | null;
  readonly signal?: AbortSignal;
}

export interface CommittedArtifactReference {
  readonly reference: ArtifactReference;
  readonly journal: CommittedCommandResult;
}

export class ArtifactReferenceProtocol {
  readonly #artifactStore: Pick<ArtifactStore, "put" | "verify">;
  readonly #actor: ArtifactReferenceCommandSink;

  constructor(options: ArtifactReferenceProtocolOptions) {
    this.#artifactStore = options.artifactStore;
    this.#actor = options.actor;
  }

  async commit(input: CommitArtifactReferenceInput): Promise<CommittedArtifactReference> {
    input.signal?.throwIfAborted();
    const reference = await this.#artifactStore.put(
      { threadId: input.threadId, content: input.content },
      input.signal,
    );
    await this.#artifactStore.verify(reference, input.signal);
    const journal = await this.#actor.submit({
      commandId: input.commandId,
      causationId: input.causationId ?? null,
      correlationId: input.correlationId,
      command: { type: "artifact.reference", reference },
    });
    return { reference, journal };
  }
}
