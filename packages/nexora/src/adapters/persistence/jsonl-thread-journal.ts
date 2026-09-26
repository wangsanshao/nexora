import { appendFileSync, existsSync, readFileSync } from "node:fs";

import type { CommandId, RecordId, ThreadId } from "../../domain/model.js";
import { replayThread } from "../../domain/reducer.js";
import type { ThreadRecord } from "../../domain/records.js";
import type { ThreadJournal } from "../../ports/thread-journal.js";

export class JsonlThreadJournal implements ThreadJournal {
  readonly #threadId: ThreadId;
  readonly #filePath: string;
  readonly #records: ThreadRecord[] = [];

  constructor(threadId: ThreadId, filePath: string) {
    this.#threadId = threadId;
    this.#filePath = filePath;
    if (existsSync(filePath)) {
      const lines = readFileSync(filePath, "utf8").split("\n").filter((line) => line.length > 0);
      for (const line of lines) {
        const record = JSON.parse(line) as ThreadRecord;
        this.#appendInMemory(record);
      }
      if (this.#records.length > 0) {
        replayThread(this.#records);
      }
    }
  }

  readAll(signal?: AbortSignal): readonly ThreadRecord[] {
    signal?.throwIfAborted();
    return this.#records.map((record) => structuredClone(record) as ThreadRecord);
  }

  append(record: ThreadRecord, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    const snapshot = structuredClone(record) as ThreadRecord;
    this.#appendInMemory(snapshot);
    appendFileSync(this.#filePath, `${JSON.stringify(redactKnownCredentials(snapshot))}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  findByRecordId(recordId: RecordId, signal?: AbortSignal): ThreadRecord | null {
    signal?.throwIfAborted();
    const record = this.#records.find((candidate) => candidate.recordId === recordId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): ThreadRecord | null {
    signal?.throwIfAborted();
    const record = this.#records.find(
      (candidate) => candidate.causationId.type === "command" && candidate.causationId.id === commandId,
    );
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  #appendInMemory(record: ThreadRecord): void {
    if (record.threadId !== this.#threadId) {
      throw new Error("ThreadRecord belongs to another Thread journal");
    }
    const expectedSequence = this.#records.length + 1;
    if (record.recordSequence !== expectedSequence) {
      throw new Error(`recordSequence must be ${expectedSequence}; received ${record.recordSequence}`);
    }
    if (this.#records.some((candidate) => candidate.recordId === record.recordId)) {
      throw new Error(`Duplicate recordId: ${record.recordId}`);
    }
    this.#records.push(record);
  }
}

export function redactKnownCredentials(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactKnownCredentials);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      isCredentialKey(key) ? "[REDACTED]" : redactKnownCredentials(child),
    ]),
  );
}

function isCredentialKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  return normalized === "authorization" || normalized === "cookie" || normalized.includes("token") || normalized.includes("secret") || normalized.includes("password");
}
