import type { ThreadId } from "../../domain/model.js";
import type { ThreadRecord } from "../../domain/records.js";
import type {
  ThreadProjectionSnapshot,
  ThreadProjectionSummary,
  ThreadSearchResponse,
} from "../../ports/projection-store.js";
import {
  ProjectionIntegrityError,
  type SqliteProjectionCore,
  type SqliteProjectionDiagnostics,
} from "./sqlite-projection-core.js";

export const projectionWorkerProtocolVersion = 1;

export interface ProjectionWorkerReady {
  readonly type: "ready";
  readonly protocolVersion: typeof projectionWorkerProtocolVersion;
  readonly diagnostics: SqliteProjectionDiagnostics;
}

export interface ProjectionWorkerDiagnostic {
  readonly type: "diagnostic";
  readonly level: "warn";
  readonly code: string;
  readonly message: string;
}

export type ProjectionWorkerRequest =
  | { readonly id: number; readonly type: "apply"; readonly threadId: ThreadId; readonly records: readonly ThreadRecord[]; readonly confirmedThrough: number }
  | { readonly id: number; readonly type: "read"; readonly threadId: ThreadId }
  | { readonly id: number; readonly type: "watermark"; readonly threadId: ThreadId }
  | { readonly id: number; readonly type: "rebuild"; readonly threadId: ThreadId; readonly records: readonly ThreadRecord[] }
  | { readonly id: number; readonly type: "list"; readonly limit?: number }
  | { readonly id: number; readonly type: "delete"; readonly threadId: ThreadId }
  | {
      readonly id: number;
      readonly type: "search";
      readonly query: string;
      readonly limit: number;
      readonly maxMatchesPerThread: number;
    }
  | { readonly id: number; readonly type: "diagnostics" }
  | { readonly id: number; readonly type: "close" };

export interface ProjectionWorkerFailure {
  readonly code: string;
  readonly message: string;
}

export type ProjectionWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly result: ProjectionWorkerResult }
  | { readonly id: number; readonly ok: false; readonly error: ProjectionWorkerFailure };

export type ProjectionWorkerResult =
  | { readonly watermark: number }
  | { readonly snapshot: ThreadProjectionSnapshot | null }
  | { readonly watermarkValue: number }
  | { readonly summaries: readonly ThreadProjectionSummary[] }
  | { readonly deleted: boolean }
  | { readonly search: ThreadSearchResponse }
  | { readonly diagnostics: SqliteProjectionDiagnostics }
  | { readonly closed: true };

const maxMessageRecords = 4_096;
const maxThreadIdLength = 512;

export function parseProjectionWorkerRequest(value: unknown): ProjectionWorkerRequest {
  if (typeof value !== "object" || value === null) {
    throw new ProjectionIntegrityError("projection_worker_message_invalid", "Projection worker message must be an object");
  }
  const message = value as Record<string, unknown>;
  if (message.protocolVersion !== projectionWorkerProtocolVersion) {
    throw new ProjectionIntegrityError("projection_protocol_mismatch", "Projection worker protocol version is unsupported");
  }
  if (typeof message.id !== "number" || !Number.isSafeInteger(message.id) || message.id < 1) {
    throw new ProjectionIntegrityError("projection_worker_message_invalid", "Projection worker message id is invalid");
  }
  const id = message.id;
  switch (message.type) {
    case "apply":
      return { id, type: "apply", threadId: readThreadId(message.threadId), records: readRecords(message.records), confirmedThrough: readNonNegativeInteger(message.confirmedThrough) };
    case "rebuild":
      return { id, type: "rebuild", threadId: readThreadId(message.threadId), records: readRecords(message.records) };
    case "read":
      return { id, type: "read", threadId: readThreadId(message.threadId) };
    case "watermark":
      return { id, type: "watermark", threadId: readThreadId(message.threadId) };
    case "list":
      return { id, type: "list", ...(message.limit === undefined ? {} : { limit: readListLimit(message.limit) }) };
    case "delete":
      return { id, type: "delete", threadId: readThreadId(message.threadId) };
    case "search":
      return {
        id,
        type: "search",
        query: readSearchQuery(message.query),
        limit: readListLimit(message.limit),
        maxMatchesPerThread: readListLimit(message.maxMatchesPerThread),
      };
    case "diagnostics":
      return { id, type: "diagnostics" };
    case "close":
      return { id, type: "close" };
    default:
      throw new ProjectionIntegrityError("projection_worker_message_invalid", "Projection worker message type is invalid");
  }
}

export function handleProjectionWorkerRequest(
  core: SqliteProjectionCore,
  request: ProjectionWorkerRequest,
): ProjectionWorkerResult {
  switch (request.type) {
    case "apply":
      core.applyConfirmed(request.records, request.confirmedThrough);
      return { watermark: core.getWatermark(request.threadId) };
    case "rebuild":
      core.rebuild(request.threadId, request.records);
      return { watermark: core.getWatermark(request.threadId) };
    case "watermark":
      return { watermarkValue: core.getWatermark(request.threadId) };
    case "read":
      return { snapshot: core.readThread(request.threadId) };
    case "list":
      return { summaries: core.listThreads(request.limit === undefined ? {} : { limit: request.limit }) };
    case "delete":
      return { deleted: core.deleteThread(request.threadId) };
    case "search":
      return {
        search: core.searchThreads({
          query: request.query,
          limit: request.limit,
          maxMatchesPerThread: request.maxMatchesPerThread,
        }),
      };
    case "diagnostics":
      return { diagnostics: core.diagnostics() };
    case "close":
      core.close();
      return { closed: true };
  }
}

export function toProjectionWorkerFailure(error: unknown): ProjectionWorkerFailure {
  if (error instanceof ProjectionIntegrityError) {
    return { code: error.code, message: sanitize(error.message) };
  }
  if (error instanceof Error) {
    return { code: "projection_failure", message: sanitize(error.message) };
  }
  return { code: "projection_failure", message: "Projection worker failed" };
}

function readThreadId(value: unknown): ThreadId {
  if (typeof value !== "string" || value.length === 0 || value.length > maxThreadIdLength || value.includes("\0")) {
    throw new ProjectionIntegrityError("projection_thread_id_invalid", "Projection threadId is invalid");
  }
  return value as ThreadId;
}

function readRecords(value: unknown): readonly ThreadRecord[] {
  if (!Array.isArray(value) || value.length > maxMessageRecords) {
    throw new ProjectionIntegrityError("projection_records_invalid", "Projection records must be a bounded array");
  }
  return value as readonly ThreadRecord[];
}

function readListLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 500) {
    throw new ProjectionIntegrityError("projection_list_limit_invalid", "Projection list limit must be between 1 and 500");
  }
  return value;
}

function readSearchQuery(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || value.includes("\0")) {
    throw new ProjectionIntegrityError("projection_search_query_invalid", "Projection search query is invalid");
  }
  return value;
}

function readNonNegativeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ProjectionIntegrityError("projection_confirmed_through_invalid", "confirmedThrough must be a non-negative safe integer");
  }
  return value;
}

function sanitize(message: string): string {
  return message.replaceAll(/[\x00-\x1f\x7f]/g, " ").slice(0, 256);
}
