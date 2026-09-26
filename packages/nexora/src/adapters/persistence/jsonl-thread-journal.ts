import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import type { CommandId, RecordId, ThreadId } from "../../domain/model.js";
import { replayThread } from "../../domain/reducer.js";
import type { ThreadRecord } from "../../domain/records.js";
import {
  ThreadJournalTerminalFailureError,
  type JournalAppendAck,
  type JournalBarrierAck,
  type JournalBarrierRequest,
  type ThreadJournal,
} from "../../ports/thread-journal.js";

export class JsonlThreadJournal implements ThreadJournal {
  readonly #threadId: ThreadId;
  readonly #filePath: string;
  readonly #records: ThreadRecord[] = [];
  readonly #recordsById = new Map<RecordId, ThreadRecord>();
  readonly #recordsByCommandId = new Map<CommandId, ThreadRecord>();
  #highestDurableRecordSequence = 0;
  #terminalFailure: ThreadJournalTerminalFailureError | null = null;

  constructor(threadId: ThreadId, filePath: string) {
    this.#threadId = threadId;
    this.#filePath = filePath;
    if (existsSync(filePath)) {
      try {
        const lines = readFileSync(filePath, "utf8").split("\n");
        if (lines.at(-1) !== "") {
          throw new Error("JSONL journal has an unterminated tail line");
        }
        for (const line of lines.slice(0, -1)) {
          if (line.length === 0) {
            throw new Error("JSONL journal contains an empty line");
          }
          const record = JSON.parse(line) as ThreadRecord;
          this.#appendInMemory(record);
        }
        if (this.#records.length > 0) {
          replayThread(this.#records);
          this.#highestDurableRecordSequence = this.#records.at(-1)!.recordSequence;
        }
      } catch (error) {
        throw new ThreadJournalTerminalFailureError("JSONL journal failed to load", { cause: error });
      }
    }
  }

  readAll(signal?: AbortSignal): readonly ThreadRecord[] {
    this.#assertUsable();
    signal?.throwIfAborted();
    return this.#records.map((record) => structuredClone(record) as ThreadRecord);
  }

  append(record: ThreadRecord, signal?: AbortSignal): JournalAppendAck {
    this.#assertUsable();
    signal?.throwIfAborted();
    const snapshot = structuredClone(record) as ThreadRecord;
    this.#validateNextRecord(snapshot);
    try {
      writeFullLine(this.#filePath, `${JSON.stringify(redactKnownCredentials(snapshot))}\n`);
      this.#appendInMemory(snapshot);
      return { recordSequence: snapshot.recordSequence };
    } catch (error) {
      throw this.#failTerminal("JSONL journal append failed", error);
    }
  }

  barrier(request: JournalBarrierRequest, signal?: AbortSignal): JournalBarrierAck {
    this.#assertUsable();
    signal?.throwIfAborted();
    if (
      !Number.isSafeInteger(request.throughRecordSequence) ||
      request.throughRecordSequence < 0 ||
      request.throughRecordSequence > this.#records.length
    ) {
      throw this.#failTerminal("JSONL journal barrier exceeds appended records");
    }
    try {
      syncFile(this.#filePath);
      this.#highestDurableRecordSequence = Math.max(
        this.#highestDurableRecordSequence,
        request.throughRecordSequence,
      );
      return { highestDurableRecordSequence: this.#highestDurableRecordSequence };
    } catch (error) {
      throw this.#failTerminal("JSONL journal barrier failed", error);
    }
  }

  findByRecordId(recordId: RecordId, signal?: AbortSignal): ThreadRecord | null {
    this.#assertUsable();
    signal?.throwIfAborted();
    const record = this.#recordsById.get(recordId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): ThreadRecord | null {
    this.#assertUsable();
    signal?.throwIfAborted();
    const record = this.#recordsByCommandId.get(commandId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  close(signal?: AbortSignal): void {
    signal?.throwIfAborted();
  }

  #appendInMemory(record: ThreadRecord): void {
    this.#validateNextRecord(record);
    this.#records.push(record);
    this.#recordsById.set(record.recordId, record);
    if (record.causationId.type === "command") {
      this.#recordsByCommandId.set(record.causationId.id, record);
    }
  }

  #validateNextRecord(record: ThreadRecord): void {
    if (record.threadId !== this.#threadId) {
      throw new Error("ThreadRecord belongs to another Thread journal");
    }
    const expectedSequence = this.#records.length + 1;
    if (record.recordSequence !== expectedSequence) {
      throw new Error(`recordSequence must be ${expectedSequence}; received ${record.recordSequence}`);
    }
    if (this.#recordsById.has(record.recordId)) {
      throw new Error(`Duplicate recordId: ${record.recordId}`);
    }
    if (
      record.causationId.type === "command" &&
      this.#recordsByCommandId.has(record.causationId.id)
    ) {
      throw new Error(`Duplicate commandId: ${record.causationId.id}`);
    }
  }

  #assertUsable(): void {
    if (this.#terminalFailure) {
      throw this.#terminalFailure;
    }
  }

  #failTerminal(message: string, cause?: unknown): ThreadJournalTerminalFailureError {
    if (!this.#terminalFailure) {
      this.#terminalFailure = new ThreadJournalTerminalFailureError(message, { cause });
    }
    return this.#terminalFailure;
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

function writeFullLine(filePath: string, line: string): void {
  const fd = openSync(filePath, "a", 0o600);
  try {
    const bytes = Buffer.from(line, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

function syncFile(filePath: string): void {
  const fd = openSync(filePath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectoryIfSupported(path.dirname(filePath));
}

function syncDirectoryIfSupported(directoryPath: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(directoryPath, "r");
    fsyncSync(fd);
  } catch {
    // Some platforms do not allow directory fsync; Stage 3a only requires file-level barrier.
  } finally {
    if (fd !== null) {
      closeSync(fd);
    }
  }
}

function isCredentialKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  return (
    normalized === "authorization" ||
    normalized === "cookie" ||
    normalized.includes("token") ||
    normalized.includes("secret") ||
    normalized.includes("password")
  );
}
