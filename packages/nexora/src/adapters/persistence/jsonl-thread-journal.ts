import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  truncateSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { type DurabilitySyncHooks, syncDirectoryStrict, syncFileStrict } from "./durability-sync.js";
import { assertNonSymlinkDirectory, assertRegularFileIfExists, type StateDirectoryPlatformHooks } from "./state-directory.js";
import { recordContainsImages } from "../../domain/artifact-reference-extractor.js";
import { assertNoCredentialFields } from "../../domain/credential-fields.js";
import { cloneJsonValue } from "../../domain/json-value.js";
import { STORED_STEP_SNAPSHOT_LIMITS } from "../../domain/step-snapshot.js";
import type { CommandId, RecordId, ThreadId } from "../../domain/model.js";
import { replayThread } from "../../domain/reducer.js";
import type { ThreadRecord } from "../../domain/records.js";
import {
  ThreadJournalClosedError,
  ThreadJournalTerminalFailureError,
  type JournalAppendAck,
  type JournalBarrierAck,
  type JournalBarrierRequest,
  type JournalCloseAck,
  type ThreadJournal,
} from "../../ports/thread-journal.js";

export interface JsonlThreadJournalOptions {
  readonly durabilityHooks?: DurabilitySyncHooks;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
}

export class JsonlThreadJournal implements ThreadJournal {
  readonly #threadId: ThreadId;
  readonly #filePath: string;
  readonly #durabilityHooks: DurabilitySyncHooks;
  readonly #stateDirectoryHooks: StateDirectoryPlatformHooks;
  readonly #records: ThreadRecord[] = [];
  readonly #recordsById = new Map<RecordId, ThreadRecord>();
  readonly #recordsByCommandId = new Map<CommandId, ThreadRecord>();
  #closedAck: JournalCloseAck | null = null;
  #fileCreated = false;
  #directorySyncedAfterCreate = false;
  #highestDurableRecordSequence = 0;
  #terminalFailure: ThreadJournalTerminalFailureError | null = null;

  constructor(threadId: ThreadId, filePath: string, options: JsonlThreadJournalOptions = {}) {
    this.#threadId = threadId;
    this.#filePath = filePath;
    this.#fileCreated = !existsSync(filePath);
    this.#durabilityHooks = options.durabilityHooks ?? {};
    this.#stateDirectoryHooks = options.stateDirectoryHooks ?? {};
    try {
      assertJournalPathSafe(filePath, this.#stateDirectoryHooks);
      if (existsSync(filePath)) {
        const loadResult = readRecoverableJsonl(filePath);
        for (const record of parseJsonlRecords(loadResult.lines)) {
          this.#appendInMemory(record);
        }
        if (this.#records.length > 0) {
          replayThread(this.#records);
          this.#highestDurableRecordSequence = this.#records.at(-1)!.recordSequence;
        }
        if (loadResult.truncatedTail) {
          truncateSync(filePath, loadResult.validPrefixBytes);
          syncJournalFile(filePath, this.#durabilityHooks);
        }
      }
    } catch (error) {
      throw new ThreadJournalTerminalFailureError("JSONL journal failed to load", { cause: error });
    }
  }

  static readRecords(threadId: ThreadId, filePath: string, options: Pick<JsonlThreadJournalOptions, "stateDirectoryHooks"> = {}): readonly ThreadRecord[] {
    try {
      assertJournalPathSafe(filePath, options.stateDirectoryHooks ?? {});
      const records = parseJsonlRecords(readRecoverableJsonl(filePath).lines);
      const recordsById = new Map<RecordId, ThreadRecord>();
      const recordsByCommandId = new Map<CommandId, ThreadRecord>();
      for (const [index, record] of records.entries()) {
        validateNextRecord(record, threadId, index + 1, recordsById, recordsByCommandId);
        recordsById.set(record.recordId, record);
        if (record.causationId.type === "command") recordsByCommandId.set(record.causationId.id, record);
      }
      if (records.length > 0) replayThread(records);
      return records;
    } catch (error) {
      throw new ThreadJournalTerminalFailureError("JSONL journal failed to load", { cause: error });
    }
  }

  readAll(signal?: AbortSignal): readonly ThreadRecord[] {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    return this.#records.map((record) => structuredClone(record) as ThreadRecord);
  }

  append(record: ThreadRecord, signal?: AbortSignal): JournalAppendAck {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    const snapshot = structuredClone(record) as ThreadRecord;
    this.#validateNextRecord(snapshot);
    try {
      assertJournalPathSafe(this.#filePath, this.#stateDirectoryHooks);
      assertStoredCredentialSafety(snapshot);
      writeFullLine(this.#filePath, `${JSON.stringify(snapshot)}\n`);
      this.#syncDirectoryAfterCreate();
      this.#appendInMemory(snapshot);
      return { recordSequence: snapshot.recordSequence };
    } catch (error) {
      throw this.#failTerminal("JSONL journal append failed", error);
    }
  }

  barrier(request: JournalBarrierRequest, signal?: AbortSignal): JournalBarrierAck {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    if (
      !Number.isSafeInteger(request.throughRecordSequence) ||
      request.throughRecordSequence < 0 ||
      request.throughRecordSequence > this.#records.length
    ) {
      throw this.#failTerminal("JSONL journal barrier exceeds appended records");
    }
    try {
      assertJournalPathSafe(this.#filePath, this.#stateDirectoryHooks);
      syncFileStrict(this.#filePath, this.#durabilityHooks);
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
    this.#assertOpen();
    signal?.throwIfAborted();
    const record = this.#recordsById.get(recordId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): ThreadRecord | null {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    const record = this.#recordsByCommandId.get(commandId);
    return record ? (structuredClone(record) as ThreadRecord) : null;
  }

  close(signal?: AbortSignal): JournalCloseAck {
    this.#assertUsable();
    signal?.throwIfAborted();
    if (!this.#closedAck) {
      try {
        const barrier = this.barrier({ throughRecordSequence: this.#records.length }, signal);
        this.#closedAck = {
          status: "closed",
          closedRecordSequence: this.#records.length,
          highestDurableRecordSequence: barrier.highestDurableRecordSequence,
        };
      } catch (error) {
        throw this.#failTerminal("JSONL journal close failed", error);
      }
    }
    return this.#closedAck;
  }

  #appendInMemory(record: ThreadRecord): void {
    this.#validateNextRecord(record);
    this.#records.push(record);
    this.#recordsById.set(record.recordId, record);
    if (record.causationId.type === "command") {
      this.#recordsByCommandId.set(record.causationId.id, record);
    }
  }

  /**
   * Directory entries only change when the file is created, so the parent
   * directory is synced once per process (ADR-0031 §2/§6). Barrier itself is a
   * file-level sync.
   */
  #syncDirectoryAfterCreate(): void {
    if (!this.#fileCreated || this.#directorySyncedAfterCreate) return;
    syncDirectoryStrict(path.dirname(this.#filePath), this.#durabilityHooks);
    this.#directorySyncedAfterCreate = true;
  }

  #validateNextRecord(record: ThreadRecord): void {
    validateNextRecord(record, this.#threadId, this.#records.length + 1, this.#recordsById, this.#recordsByCommandId);
  }

  #assertOpen(): void {
    if (this.#closedAck) {
      throw new ThreadJournalClosedError();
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

function parseJsonlRecords(lines: readonly string[]): readonly ThreadRecord[] {
  return lines.map((line) => {
    if (line.length === 0) throw new Error("JSONL journal contains an empty line");
    const record = JSON.parse(line) as ThreadRecord;
    assertStoredCredentialSafety(record);
    return record;
  });
}

function validateNextRecord(
  record: ThreadRecord,
  threadId: ThreadId,
  expectedSequence: number,
  recordsById: ReadonlyMap<RecordId, ThreadRecord>,
  recordsByCommandId: ReadonlyMap<CommandId, ThreadRecord>,
): void {
  if (record.threadId !== threadId) throw new Error("ThreadRecord belongs to another Thread journal");
  if (record.recordSequence !== expectedSequence) throw new Error(`recordSequence must be ${expectedSequence}; received ${record.recordSequence}`);
  if (recordsById.has(record.recordId)) throw new Error(`Duplicate recordId: ${record.recordId}`);
  if (record.causationId.type === "command" && recordsByCommandId.has(record.causationId.id)) throw new Error(`Duplicate commandId: ${record.causationId.id}`);
}

function assertStoredCredentialSafety(record: ThreadRecord): void {
  if (recordContainsImages(record)) throw new Error("Legacy JSONL journals do not support image input");
  const value = cloneJsonValue(record, STORED_STEP_SNAPSHOT_LIMITS.jsonValue);
  const payload = record.payload;
  // Opaque state is an uninterpreted provider recovery protocol, not credential configuration.
  if (payload.type === "modelItem.appended" && payload.item.itemType === "provider_opaque_state") {
    assertNoCredentialFields({ ...record, payload: { ...payload, item: { ...payload.item, payload: null } } }, "journal", true);
    return;
  }
  assertNoCredentialFields(value, "journal", true);
  if (payload.type === "modelItem.appended" && payload.item.itemType === "tool_call") {
    assertNoCredentialFields(cloneJsonValue(JSON.parse(payload.item.argumentsJson), STORED_STEP_SNAPSHOT_LIMITS.jsonValue), "tool arguments");
  }
}

function readRecoverableJsonl(filePath: string): { readonly lines: readonly string[]; readonly truncatedTail: boolean; readonly validPrefixBytes: number } {
  const content = readFileSync(filePath);
  if (content.byteLength === 0) {
    return { lines: [], truncatedTail: false, validPrefixBytes: 0 };
  }
  const lastNewline = content.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    return { lines: [], truncatedTail: true, validPrefixBytes: 0 };
  }
  const validPrefixBytes = lastNewline + 1;
  const complete = content.subarray(0, validPrefixBytes).toString("utf8");
  return {
    lines: complete.split("\n").slice(0, -1),
    truncatedTail: validPrefixBytes < content.byteLength,
    validPrefixBytes,
  };
}

function assertJournalPathSafe(filePath: string, hooks: StateDirectoryPlatformHooks): void {
  assertNonSymlinkDirectory(path.dirname(filePath), "Journal directory", hooks);
  assertRegularFileIfExists(filePath, "Journal file", hooks);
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

function syncJournalFile(filePath: string, hooks: DurabilitySyncHooks): void {
  syncFileStrict(filePath, hooks);
}
