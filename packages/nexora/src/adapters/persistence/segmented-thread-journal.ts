import { existsSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";

import { artifactReferencesInRecord, recordContainsImages } from "../../domain/artifact-reference-extractor.js";
import { assertNoCredentialFields } from "../../domain/credential-fields.js";
import { cloneJsonValue } from "../../domain/json-value.js";
import type { CommandId, RecordId, ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import { replayThread } from "../../domain/reducer.js";
import { STORED_STEP_SNAPSHOT_LIMITS } from "../../domain/step-snapshot.js";
import {
  ThreadJournalClosedError,
  ThreadJournalTerminalFailureError,
  type JournalAppendAck,
  type JournalBarrierAck,
  type JournalBarrierRequest,
  type JournalCloseAck,
  type ThreadJournal,
} from "../../ports/thread-journal.js";
import { type DurabilitySyncHooks, renameStrict, syncDirectoryStrict, syncFileStrict } from "./durability-sync.js";
import {
  assertNonSymlinkDirectory,
  assertRegularFileIfExists,
  ensureThreadDirectory,
  threadDirectoryPath,
  threadJournalManifestPath,
  threadJournalSegmentPath,
  threadJournalSegmentsDirectoryPath,
  type StateDirectoryPlatformHooks,
} from "./state-directory.js";

export interface SegmentedThreadJournalOptions {
  readonly durabilityHooks?: DurabilitySyncHooks;
  readonly maxSegmentBytes?: number;
  readonly maxSegmentRecords?: number;
  readonly stateDirectoryHooks?: StateDirectoryPlatformHooks;
}

interface ThreadJournalManifest {
  readonly activeSegmentId: string;
  readonly highestDurableRecordSequence: number;
  readonly kind: "nexora.threadJournal.manifest";
  readonly layout: "jsonl-segments";
  readonly schemaVersion: 1 | 2;
  readonly segments: readonly ThreadJournalSegmentManifestV1[];
  readonly threadId: ThreadId;
}

interface ThreadJournalSegmentManifestV1 {
  readonly closed: boolean;
  readonly firstRecordSequence: number;
  readonly lastRecordSequence: number | null;
  readonly relativePath: string;
  readonly schemaVersion: 1;
  readonly segmentId: string;
}

interface LoadedSegment {
  readonly bytes: number;
  readonly count: number;
  readonly lines: readonly string[];
  readonly truncatedTail: boolean;
  readonly validPrefixBytes: number;
}

const defaultMaxSegmentBytes = 1024 * 1024;
const defaultMaxSegmentRecords = 4096;

export class SegmentedThreadJournal implements ThreadJournal {
  readonly #durabilityHooks: DurabilitySyncHooks;
  readonly #manifestPath: string;
  readonly #maxSegmentBytes: number;
  readonly #maxSegmentRecords: number;
  readonly #records: ThreadRecord[] = [];
  readonly #recordsByCommandId = new Map<CommandId, ThreadRecord>();
  readonly #recordsById = new Map<RecordId, ThreadRecord>();
  readonly #segmentsDirectory: string;
  readonly #stateDirectoryHooks: StateDirectoryPlatformHooks;
  readonly #stateRoot: string;
  readonly #threadDirectory: string;
  readonly #threadId: ThreadId;
  #closedAck: JournalCloseAck | null = null;
  #activeSegmentByteLength = 0;
  #activeSegmentRecordCount = 0;
  #highestDurableRecordSequence = 0;
  #manifest: ThreadJournalManifest;
  #terminalFailure: ThreadJournalTerminalFailureError | null = null;

  constructor(threadId: ThreadId, stateRoot: string, options: SegmentedThreadJournalOptions = {}) {
    this.#threadId = threadId;
    this.#stateRoot = path.resolve(stateRoot);
    this.#stateDirectoryHooks = options.stateDirectoryHooks ?? {};
    this.#durabilityHooks = options.durabilityHooks ?? {};
    this.#maxSegmentBytes = options.maxSegmentBytes ?? defaultMaxSegmentBytes;
    this.#maxSegmentRecords = options.maxSegmentRecords ?? defaultMaxSegmentRecords;
    this.#threadDirectory = ensureThreadDirectory(this.#stateRoot, threadId, this.#stateDirectoryHooks);
    this.#manifestPath = threadJournalManifestPath(this.#stateRoot, threadId);
    this.#segmentsDirectory = threadJournalSegmentsDirectoryPath(this.#stateRoot, threadId);
    try {
      assertPositiveLimit(this.#maxSegmentBytes, "maxSegmentBytes");
      assertPositiveLimit(this.#maxSegmentRecords, "maxSegmentRecords");
      if (!existsSync(this.#manifestPath)) {
        this.#initializeEmptyManifest();
      }
      this.#manifest = this.#loadManifest();
      this.#loadSegments();
    } catch (error) {
      throw new ThreadJournalTerminalFailureError("Segmented thread journal failed to load", { cause: error });
    }
  }

  static readRecords(
    threadId: ThreadId,
    stateRoot: string,
    options: { readonly durableOnly?: boolean; readonly stateDirectoryHooks?: StateDirectoryPlatformHooks } = {},
  ): readonly ThreadRecord[] {
    const hooks = options.stateDirectoryHooks ?? {};
    try {
      assertNonSymlinkDirectory(threadDirectoryPath(stateRoot, threadId), "Thread directory", hooks);
      const manifest = readManifest(threadJournalManifestPath(stateRoot, threadId), threadId, hooks);
      assertNonSymlinkDirectory(threadJournalSegmentsDirectoryPath(stateRoot, threadId), "Journal segments directory", hooks);
      const records: ThreadRecord[] = [];
      const recordsById = new Map<RecordId, ThreadRecord>();
      const recordsByCommandId = new Map<CommandId, ThreadRecord>();
      for (const segment of manifest.segments) {
        const loaded = loadSegment(threadJournalSegmentPath(stateRoot, threadId, segment.segmentId), segment.closed, hooks);
        const count = options.durableOnly
          ? Math.max(0, Math.min(loaded.count, manifest.highestDurableRecordSequence - records.length))
          : loaded.count;
        for (const record of parseSegmentRecords(loaded, segment, manifest.schemaVersion, count)) {
          validateNextRecord(record, threadId, records.length + 1, recordsById, recordsByCommandId);
          records.push(record);
          recordsById.set(record.recordId, record);
          if (record.causationId.type === "command") recordsByCommandId.set(record.causationId.id, record);
        }
      }
      if (manifest.highestDurableRecordSequence > records.length) {
        throw new Error("Journal manifest durable sequence exceeds recovered records");
      }
      if (records.length > 0) replayThread(records);
      return records;
    } catch (error) {
      throw new ThreadJournalTerminalFailureError("Segmented thread journal failed to load", { cause: error });
    }
  }

  append(record: ThreadRecord, signal?: AbortSignal): JournalAppendAck {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    const snapshot = structuredClone(record) as ThreadRecord;
    this.#validateNextRecord(snapshot);
    try {
      assertStoredCredentialSafety(snapshot);
      artifactReferencesInRecord(snapshot);
      const line = `${JSON.stringify(snapshot)}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (recordContainsImages(snapshot) && this.#manifest.schemaVersion === 1) {
        const upgraded: ThreadJournalManifest = { ...this.#manifest, schemaVersion: 2 };
        this.#publishManifest(upgraded);
        this.#manifest = upgraded;
      }
      if (this.#shouldRotate(lineBytes)) {
        this.#rotateSegment(snapshot.recordSequence);
      }
      writeFileSync(this.#activeSegmentPath(), line, { flag: "a", mode: 0o600 });
      this.#activeSegmentByteLength += lineBytes;
      this.#activeSegmentRecordCount += 1;
      this.#appendInMemory(snapshot);
      this.#updateActiveSegment(snapshot.recordSequence, false);
      return { recordSequence: snapshot.recordSequence };
    } catch (error) {
      throw this.#failTerminal("Segmented thread journal append failed", error);
    }
  }

  barrier(request: JournalBarrierRequest, signal?: AbortSignal): JournalBarrierAck {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(request.throughRecordSequence) || request.throughRecordSequence < 0 || request.throughRecordSequence > this.#records.length) {
      throw this.#failTerminal("Segmented thread journal barrier exceeds appended records");
    }
    try {
      this.#syncSegmentsThrough(request.throughRecordSequence);
      this.#highestDurableRecordSequence = Math.max(this.#highestDurableRecordSequence, request.throughRecordSequence);
      this.#manifest = { ...this.#manifest, highestDurableRecordSequence: this.#highestDurableRecordSequence };
      this.#publishManifest(this.#manifest);
      return { highestDurableRecordSequence: this.#highestDurableRecordSequence };
    } catch (error) {
      throw this.#failTerminal("Segmented thread journal barrier failed", error);
    }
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
        throw this.#failTerminal("Segmented thread journal close failed", error);
      }
    }
    return this.#closedAck;
  }

  findByCommandId(commandId: CommandId, signal?: AbortSignal): ThreadRecord | null {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    const record = this.#recordsByCommandId.get(commandId);
    return record ? structuredClone(record) as ThreadRecord : null;
  }

  findByRecordId(recordId: RecordId, signal?: AbortSignal): ThreadRecord | null {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    const record = this.#recordsById.get(recordId);
    return record ? structuredClone(record) as ThreadRecord : null;
  }

  readAll(signal?: AbortSignal): readonly ThreadRecord[] {
    this.#assertUsable();
    this.#assertOpen();
    signal?.throwIfAborted();
    return this.#records.map((record) => structuredClone(record) as ThreadRecord);
  }

  #activeSegment(): ThreadJournalSegmentManifestV1 {
    const segment = this.#manifest.segments.find((item) => item.segmentId === this.#manifest.activeSegmentId);
    if (!segment) throw new Error("Active segment is missing from manifest");
    return segment;
  }

  #activeSegmentPath(): string {
    return this.#segmentPath(this.#manifest.activeSegmentId);
  }

  #appendInMemory(record: ThreadRecord): void {
    this.#validateNextRecord(record);
    this.#records.push(record);
    this.#recordsById.set(record.recordId, record);
    if (record.causationId.type === "command") this.#recordsByCommandId.set(record.causationId.id, record);
  }

  #assertOpen(): void {
    if (this.#closedAck) throw new ThreadJournalClosedError();
  }

  #assertUsable(): void {
    if (this.#terminalFailure) throw this.#terminalFailure;
  }

  #failTerminal(message: string, cause?: unknown): ThreadJournalTerminalFailureError {
    if (!this.#terminalFailure) this.#terminalFailure = new ThreadJournalTerminalFailureError(message, { cause });
    return this.#terminalFailure;
  }

  #initializeEmptyManifest(): void {
    mkdirSync(this.#segmentsDirectory, { recursive: true, mode: 0o700 });
    assertNonSymlinkDirectory(this.#segmentsDirectory, "Journal segments directory", this.#stateDirectoryHooks);
    const first = segmentId(1);
    this.#ensureEmptyUnpublishedSegment(first);
    const manifest: ThreadJournalManifest = {
      activeSegmentId: first,
      highestDurableRecordSequence: 0,
      kind: "nexora.threadJournal.manifest",
      layout: "jsonl-segments",
      schemaVersion: 1,
      segments: [{ closed: false, firstRecordSequence: 1, lastRecordSequence: null, relativePath: relativeSegmentPath(first), schemaVersion: 1, segmentId: first }],
      threadId: this.#threadId,
    };
    this.#publishManifest(manifest);
  }

  #loadManifest(): ThreadJournalManifest {
    return readManifest(this.#manifestPath, this.#threadId, this.#stateDirectoryHooks);
  }

  #loadSegments(): void {
    mkdirSync(this.#segmentsDirectory, { recursive: true, mode: 0o700 });
    assertNonSymlinkDirectory(this.#segmentsDirectory, "Journal segments directory", this.#stateDirectoryHooks);
    let tailRepair: { readonly path: string; readonly validPrefixBytes: number } | undefined;
    for (const segment of this.#manifest.segments) {
      const loaded = loadSegment(this.#segmentPath(segment.segmentId), segment.closed, this.#stateDirectoryHooks);
      const records = parseSegmentRecords(loaded, segment, this.#manifest.schemaVersion);
      if (!segment.closed && loaded.truncatedTail) {
        tailRepair = { path: this.#segmentPath(segment.segmentId), validPrefixBytes: loaded.validPrefixBytes };
      }
      for (const record of records) {
        this.#appendInMemory(record);
      }
      if (segment.segmentId === this.#manifest.activeSegmentId) {
        this.#activeSegmentByteLength = loaded.bytes;
        this.#activeSegmentRecordCount = loaded.count;
      }
    }
    if (this.#manifest.highestDurableRecordSequence > this.#records.length) {
      throw new Error("Journal manifest durable sequence exceeds recovered records");
    }
    if (this.#records.length > 0) replayThread(this.#records);
    if (tailRepair) {
      truncateSync(tailRepair.path, tailRepair.validPrefixBytes);
      syncFileStrict(tailRepair.path, this.#durabilityHooks);
      syncDirectoryStrict(this.#segmentsDirectory, this.#durabilityHooks);
    }
    this.#highestDurableRecordSequence = this.#manifest.highestDurableRecordSequence;
  }

  #publishManifest(manifest: ThreadJournalManifest): void {
    const tempPath = `${this.#manifestPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    syncFileStrict(tempPath, this.#durabilityHooks);
    renameStrict(tempPath, this.#manifestPath, this.#durabilityHooks);
    syncDirectoryStrict(this.#threadDirectory, this.#durabilityHooks);
  }

  #rotateSegment(nextRecordSequence: number): void {
    const current = this.#activeSegment();
    const closedCurrent: ThreadJournalSegmentManifestV1 = { ...current, closed: true, lastRecordSequence: nextRecordSequence - 1 };
    const nextId = segmentId(Number(current.segmentId) + 1);
    syncFileStrict(this.#segmentPath(current.segmentId), this.#durabilityHooks);
    this.#ensureEmptyUnpublishedSegment(nextId);
    const next: ThreadJournalSegmentManifestV1 = { closed: false, firstRecordSequence: nextRecordSequence, lastRecordSequence: null, relativePath: relativeSegmentPath(nextId), schemaVersion: 1, segmentId: nextId };
    const segments = this.#manifest.segments.map((segment) => segment.segmentId === current.segmentId ? closedCurrent : segment).concat(next);
    this.#manifest = { ...this.#manifest, activeSegmentId: nextId, segments };
    this.#publishManifest(this.#manifest);
    this.#activeSegmentByteLength = 0;
    this.#activeSegmentRecordCount = 0;
  }

  #segmentPath(id: string): string {
    return threadJournalSegmentPath(this.#stateRoot, this.#threadId, id);
  }

  #ensureEmptyUnpublishedSegment(id: string): void {
    const segmentPath = this.#segmentPath(id);
    if (existsSync(segmentPath)) {
      assertRegularFileIfExists(segmentPath, "Journal segment", this.#stateDirectoryHooks);
      if (statSync(segmentPath).size !== 0) {
        throw new Error("Unpublished journal segment is not empty");
      }
      syncFileStrict(segmentPath, this.#durabilityHooks);
      syncDirectoryStrict(this.#segmentsDirectory, this.#durabilityHooks);
      return;
    }
    writeFileSync(segmentPath, "", { flag: "wx", mode: 0o600 });
    syncFileStrict(segmentPath, this.#durabilityHooks);
    syncDirectoryStrict(this.#segmentsDirectory, this.#durabilityHooks);
  }

  #syncSegmentsThrough(recordSequence: number): void {
    // Barrier is a file-level sync; directory entries only change on segment
    // creation or rotation, which sync their parent explicitly (ADR-0031 §2/§6).
    for (const segment of this.#manifest.segments) {
      if (segment.firstRecordSequence > recordSequence) break;
      syncFileStrict(this.#segmentPath(segment.segmentId), this.#durabilityHooks);
    }
  }

  #shouldRotate(nextLineBytes: number): boolean {
    if (this.#activeSegmentRecordCount === 0) return false;
    return this.#activeSegmentRecordCount + 1 > this.#maxSegmentRecords || this.#activeSegmentByteLength + nextLineBytes > this.#maxSegmentBytes;
  }

  #updateActiveSegment(lastRecordSequence: number, closed: boolean): void {
    const activeId = this.#manifest.activeSegmentId;
    this.#manifest = {
      ...this.#manifest,
      segments: this.#manifest.segments.map((segment) => segment.segmentId === activeId ? { ...segment, closed, lastRecordSequence } : segment),
    };
  }

  #validateNextRecord(record: ThreadRecord): void {
    validateNextRecord(record, this.#threadId, this.#records.length + 1, this.#recordsById, this.#recordsByCommandId);
  }
}

function readManifest(filePath: string, threadId: ThreadId, hooks: StateDirectoryPlatformHooks): ThreadJournalManifest {
  assertRegularFileIfExists(filePath, "Journal manifest", hooks);
  const manifest = JSON.parse(readFileSync(filePath, "utf8")) as ThreadJournalManifest;
  validateManifest(manifest, threadId);
  return manifest;
}

function parseSegmentRecords(
  loaded: LoadedSegment,
  segment: ThreadJournalSegmentManifestV1,
  schemaVersion: ThreadJournalManifest["schemaVersion"],
  count = loaded.count,
): readonly ThreadRecord[] {
  if (segment.closed && loaded.truncatedTail) throw new Error("Closed journal segment has an unterminated tail line");
  if (segment.closed && segment.lastRecordSequence !== segment.firstRecordSequence + loaded.count - 1) {
    throw new Error("Closed journal segment record count does not match manifest range");
  }
  const records = loaded.lines.slice(0, count).map((line) => JSON.parse(line) as ThreadRecord);
  if (schemaVersion === 1 && records.some(recordContainsImages)) {
    throw new Error("Image records require journal manifest schema version 2");
  }
  for (const record of records) {
    assertStoredCredentialSafety(record);
    artifactReferencesInRecord(record);
  }
  return records;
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

function assertPositiveLimit(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive safe integer`);
}

function assertStoredCredentialSafety(record: ThreadRecord): void {
  const value = cloneJsonValue(record, STORED_STEP_SNAPSHOT_LIMITS.jsonValue);
  const payload = record.payload;
  if (payload.type === "modelItem.appended" && payload.item.itemType === "provider_opaque_state") {
    assertNoCredentialFields({ ...record, payload: { ...payload, item: { ...payload.item, payload: null } } }, "journal", true);
    return;
  }
  assertNoCredentialFields(value, "journal", true);
  if (payload.type === "modelItem.appended" && payload.item.itemType === "tool_call") {
    assertNoCredentialFields(cloneJsonValue(JSON.parse(payload.item.argumentsJson), STORED_STEP_SNAPSHOT_LIMITS.jsonValue), "tool arguments");
  }
}

function loadSegment(filePath: string, closed: boolean, hooks: StateDirectoryPlatformHooks): LoadedSegment {
  assertRegularFileIfExists(filePath, "Journal segment", hooks);
  const content = readFileSync(filePath);
  if (content.byteLength === 0) return { bytes: 0, count: 0, lines: [], truncatedTail: false, validPrefixBytes: 0 };
  const lastNewline = content.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    if (closed) throw new Error("Journal segment has no newline-terminated records");
    return { bytes: 0, count: 0, lines: [], truncatedTail: true, validPrefixBytes: 0 };
  }
  const validPrefixBytes = lastNewline + 1;
  const lines = content.subarray(0, validPrefixBytes).toString("utf8").split("\n").slice(0, -1);
  for (const line of lines) if (line.length === 0) throw new Error("Journal segment contains an empty line");
  return { bytes: validPrefixBytes, count: lines.length, lines, truncatedTail: validPrefixBytes < content.byteLength, validPrefixBytes };
}

function relativeSegmentPath(id: string): string {
  return `journal-segments/${id}.jsonl`;
}

function segmentId(value: number): string {
  return String(value).padStart(16, "0");
}

function validateManifest(manifest: ThreadJournalManifest, threadId: ThreadId): void {
  if ((manifest.schemaVersion !== 1 && manifest.schemaVersion !== 2) || manifest.kind !== "nexora.threadJournal.manifest" || manifest.layout !== "jsonl-segments") throw new Error("Unsupported journal manifest");
  if (manifest.threadId !== threadId) throw new Error("Journal manifest threadId mismatch");
  if (!Number.isSafeInteger(manifest.highestDurableRecordSequence) || manifest.highestDurableRecordSequence < 0) throw new Error("Journal manifest durable sequence is invalid");
  if (manifest.segments.length === 0) throw new Error("Journal manifest must contain at least one segment");
  let expectedFirst = 1;
  for (const [index, segment] of manifest.segments.entries()) {
    if (segment.schemaVersion !== 1) throw new Error("Unsupported journal segment manifest");
    if (segment.segmentId !== segmentId(index + 1)) throw new Error("Journal segment id sequence is invalid");
    if (segment.relativePath !== relativeSegmentPath(segment.segmentId)) throw new Error("Journal segment path is invalid");
    if (segment.firstRecordSequence !== expectedFirst) throw new Error("Journal segment sequence gap or overlap");
    if (segment.closed) {
      if (segment.lastRecordSequence === null || segment.lastRecordSequence < segment.firstRecordSequence) throw new Error("Closed journal segment has invalid range");
      expectedFirst = segment.lastRecordSequence + 1;
    } else if (index !== manifest.segments.length - 1) {
      throw new Error("Only the final journal segment may be active");
    }
  }
  if (manifest.activeSegmentId !== manifest.segments.at(-1)!.segmentId) throw new Error("Journal manifest activeSegmentId mismatch");
}
