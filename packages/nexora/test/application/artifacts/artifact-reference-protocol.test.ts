import { describe, expect, it } from "vitest";

import { ArtifactReferenceProtocol } from "../../../src/application/artifacts/artifact-reference-protocol.js";
import { commandId, correlationId, recordId, threadId } from "../../../src/domain/model.js";
import type { ArtifactReference, ArtifactStore, ArtifactVerifyResult } from "../../../src/ports/artifact-store.js";
import type { CommittedCommandResult } from "../../../src/application/actor/thread-actor.js";
import type { ThreadCommandSubmission } from "../../../src/application/actor/thread-command.js";

const THREAD_ID = threadId("thread-1");
const COMMAND_ID = commandId("artifact-command-1");
const CORRELATION_ID = correlationId("correlation-1");
const REFERENCE: ArtifactReference = {
  schemaVersion: 1,
  artifactId: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  threadId: THREAD_ID,
  relativePath: "threads/thread-1/artifacts/sha256/aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bin",
  hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  sizeBytes: 5,
};

class RecordingArtifactStore implements Pick<ArtifactStore, "put" | "verify"> {
  readonly events: string[];
  failPut: Error | null = null;
  failVerify: Error | null = null;
  seenSignals: AbortSignal[] = [];

  constructor(events: string[]) {
    this.events = events;
  }

  put(_request: { readonly threadId: typeof THREAD_ID; readonly content: Uint8Array }, signal?: AbortSignal): ArtifactReference {
    if (signal) {
      this.seenSignals.push(signal);
    }
    this.events.push("artifact.put");
    if (this.failPut) {
      throw this.failPut;
    }
    return REFERENCE;
  }

  verify(_reference: ArtifactReference, signal?: AbortSignal): ArtifactVerifyResult {
    if (signal) {
      this.seenSignals.push(signal);
    }
    this.events.push("artifact.verify");
    if (this.failVerify) {
      throw this.failVerify;
    }
    return { reference: REFERENCE, verified: true };
  }
}

class RecordingActor {
  readonly submissions: ThreadCommandSubmission[] = [];
  readonly events: string[];
  failSubmit: Error | null = null;

  constructor(events: string[]) {
    this.events = events;
  }

  async submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult> {
    this.events.push(`actor.submit:${submission.command.type}`);
    this.submissions.push(submission);
    if (this.failSubmit) {
      throw this.failSubmit;
    }
    return {
      status: "committed",
      commandId: submission.commandId,
      recordId: recordId("record-1"),
      recordSequence: 1,
      activitySequence: 1,
    };
  }
}

describe("ArtifactReferenceProtocol", () => {
  it("commits artifact reference after durable put and verify", async () => {
    const events: string[] = [];
    const artifactStore = new RecordingArtifactStore(events);
    const actor = new RecordingActor(events);
    const protocol = new ArtifactReferenceProtocol({ artifactStore, actor });
    const signal = new AbortController().signal;

    const result = await protocol.commit({
      threadId: THREAD_ID,
      content: Buffer.from("hello"),
      commandId: COMMAND_ID,
      correlationId: CORRELATION_ID,
      signal,
    });

    expect(events).toEqual(["artifact.put", "artifact.verify", "actor.submit:artifact.reference"]);
    expect(result.reference).toEqual(REFERENCE);
    expect(result.journal.recordSequence).toBe(1);
    expect(actor.submissions[0]).toMatchObject({
      commandId: COMMAND_ID,
      correlationId: CORRELATION_ID,
      causationId: null,
      command: { type: "artifact.reference", reference: REFERENCE },
    });
    expect(artifactStore.seenSignals).toEqual([signal, signal]);
  });

  it("does not submit when put fails", async () => {
    const events: string[] = [];
    const artifactStore = new RecordingArtifactStore(events);
    artifactStore.failPut = new Error("put failed");
    const actor = new RecordingActor(events);
    const protocol = new ArtifactReferenceProtocol({ artifactStore, actor });

    await expect(
      protocol.commit({
        threadId: THREAD_ID,
        content: Buffer.from("hello"),
        commandId: COMMAND_ID,
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toThrow("put failed");

    expect(events).toEqual(["artifact.put"]);
    expect(actor.submissions).toHaveLength(0);
  });

  it("does not submit when verify fails", async () => {
    const events: string[] = [];
    const artifactStore = new RecordingArtifactStore(events);
    artifactStore.failVerify = new Error("verify failed");
    const actor = new RecordingActor(events);
    const protocol = new ArtifactReferenceProtocol({ artifactStore, actor });

    await expect(
      protocol.commit({
        threadId: THREAD_ID,
        content: Buffer.from("hello"),
        commandId: COMMAND_ID,
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toThrow("verify failed");

    expect(events).toEqual(["artifact.put", "artifact.verify"]);
    expect(actor.submissions).toHaveLength(0);
  });

  it("does not roll back artifact when journal submit fails", async () => {
    const events: string[] = [];
    const artifactStore = new RecordingArtifactStore(events);
    const actor = new RecordingActor(events);
    actor.failSubmit = new Error("journal failed");
    const protocol = new ArtifactReferenceProtocol({ artifactStore, actor });

    await expect(
      protocol.commit({
        threadId: THREAD_ID,
        content: Buffer.from("hello"),
        commandId: COMMAND_ID,
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toThrow("journal failed");

    expect(events).toEqual(["artifact.put", "artifact.verify", "actor.submit:artifact.reference"]);
    expect(actor.submissions).toHaveLength(1);
  });

  it("checks abort before putting", async () => {
    const events: string[] = [];
    const protocol = new ArtifactReferenceProtocol({
      artifactStore: new RecordingArtifactStore(events),
      actor: new RecordingActor(events),
    });
    const controller = new AbortController();
    controller.abort(new Error("aborted"));

    await expect(
      protocol.commit({
        threadId: THREAD_ID,
        content: Buffer.from("hello"),
        commandId: COMMAND_ID,
        correlationId: CORRELATION_ID,
        signal: controller.signal,
      }),
    ).rejects.toThrow("aborted");
    expect(events).toEqual([]);
  });
});
