import { createHash } from "node:crypto";
import { chmodSync, chownSync, closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

import type { JsonObject, JsonValue, JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition } from "../../application/tools/tool-registry.js";
import { WorkspacePathResolutionError, WorkspacePathResolver, type PatchPreimage } from "./workspace-path-resolver.js";

export interface NodeApplyPatchToolOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly maxFileBytes?: number;
  readonly maxPostimageBytes?: number;
  readonly timeoutMs?: number;
  readonly outputLimits?: JsonValueLimits;
  readonly hooks?: NodeApplyPatchToolHooks;
}

export interface NodeApplyPatchToolHooks {
  beforeCommit?(planned: { readonly relativePath: string; readonly index: number }): void;
  afterCommit?(planned: { readonly relativePath: string; readonly index: number }): void;
}

interface PatchChange {
  readonly relativePath: string;
  readonly expectedSha256: `sha256:${string}`;
  readonly find: string;
  readonly replace: string;
}

interface ApplyPatchInput {
  readonly changes: readonly PatchChange[];
}

interface PlannedPatchFile {
  readonly change: PatchChange;
  readonly preimage: PatchPreimage;
  readonly originalBytes: Uint8Array;
  readonly postBytes: Uint8Array;
  readonly postimageSha256: `sha256:${string}`;
}

interface CommittedPatchFile extends PlannedPatchFile {
  readonly metadata: { readonly preserved: readonly string[]; readonly notVerified: readonly string[] };
}

interface PatchFileResult {
  readonly relativePath: string;
  readonly outcome: "committed" | "failed" | "not_started" | "rolled_back_with_metadata_limits" | "rollback_failed";
  readonly preimageSha256: string;
  readonly postimageSha256?: string;
  readonly metadataPreserved: readonly string[];
  readonly metadataNotVerified: readonly string[];
}

const defaultMaxFileBytes = 512 * 1024;
const maxPatchChanges = 16;
const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8,
  maxArrayItems: 32,
  maxObjectEntries: 16,
  maxStringBytes: 8_192,
  maxNodes: 1_024,
  maxTotalBytes: 64 * 1024,
});

export function createNodeApplyPatchTool(options: NodeApplyPatchToolOptions): ToolDefinition<ApplyPatchInput> {
  const maxFileBytes = options.maxFileBytes ?? defaultMaxFileBytes;
  const maxPostimageBytes = options.maxPostimageBytes ?? maxFileBytes;
  const resolver = new WorkspacePathResolver({
    workspaceRoot: options.workspaceRoot,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    maxFileBytes,
  });
  return {
    name: "apply_patch",
    description: "Apply replacement patches to existing workspace files",
    revision: "node-apply-patch:v2",
    input: { schema: patchSchema, parse: parsePatchInput },
    concurrency: "exclusive",
    sideEffect: "write",
    backend: { kind: "file", revision: "node-file-patch:v2" },
    outputLimits: options.outputLimits ?? defaultOutputLimits,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    prepareIntentBinding(input, context) {
      const preimages = input.changes.map((change) => resolver.snapshotPatchPreimage(change.relativePath, context.signal));
      assertUniquePreimages(preimages);
      return {
        preconditions: {
          kind: "workspace_patch_preimages",
          files: preimages.map(patchPreconditions),
        },
        revalidate(signal) {
          for (const preimage of preimages) {
            resolver.revalidatePatchPreimage(preimage, signal);
          }
        },
      };
    },
    async execute(input, { signal }) {
      let tempPath: string | null = null;
      try {
        const plan = planPatch(input, resolver, maxPostimageBytes, signal);
        const committed: CommittedPatchFile[] = [];
        for (const [index, planned] of plan.entries()) {
          tempPath = null;
          try {
            signal.throwIfAborted();
            resolver.revalidatePatchTarget(planned.preimage, signal);
            options.hooks?.beforeCommit?.({ relativePath: planned.preimage.relativePath, index });
            tempPath = tempPathFor(planned.preimage.absolutePath, index);
            writeFullFile(tempPath, planned.postBytes);
            const metadata = preserveMetadata(tempPath, planned.preimage);
            syncFile(tempPath);
            resolver.revalidatePatchTarget(planned.preimage, signal);
            renameSync(tempPath, planned.preimage.absolutePath);
            tempPath = null;
            syncDirectory(path.dirname(planned.preimage.absolutePath));
            committed.push({ ...planned, metadata });
            options.hooks?.afterCommit?.({ relativePath: planned.preimage.relativePath, index });
          } catch (error) {
            if (tempPath) {
              rmSync(tempPath, { force: true });
            }
            if (committed.length === 0) {
              return asJson(failedBeforeCommit(plan, planned, error));
            }
            return asJson(partialResult(plan, committed, planned, error, resolver, signal));
          }
        }
        return asJson({
          status: "committed",
          files: committed.map((file) => committedResult(file)),
        });
      } catch (error) {
        if (tempPath) {
          rmSync(tempPath, { force: true });
        }
        if (error instanceof WorkspacePathResolutionError || error instanceof PatchPlanningError) {
          return asJson({ status: "failed_before_commit", files: [], error: { code: error.code, message: error.message } });
        }
        return asJson({ status: "uncertain", files: [], error: { code: "patch_uncertain", message: error instanceof Error ? error.message : "Patch outcome is uncertain" } });
      }
    },
  };
}

const patchSchema = Object.freeze({
  type: "object",
  properties: {
    changes: {
      type: "array",
      minItems: 1,
      maxItems: maxPatchChanges,
      items: {
        type: "object",
        properties: {
          relativePath: { type: "string" },
          expectedSha256: { type: "string" },
          find: { type: "string" },
          replace: { type: "string" },
        },
        required: ["relativePath", "expectedSha256", "find", "replace"],
        additionalProperties: false,
      },
    },
  },
  required: ["changes"],
  additionalProperties: false,
}) as JsonObject;

function parsePatchInput(input: unknown): ApplyPatchInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new TypeError("apply_patch input must be an object");
  }
  const changes = (input as { readonly changes?: unknown }).changes;
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > maxPatchChanges) {
    throw new TypeError(`apply_patch changes must contain between 1 and ${maxPatchChanges} changes`);
  }
  return { changes: changes.map(parsePatchChange) };
}

function parsePatchChange(change: unknown): PatchChange {
  if (typeof change !== "object" || change === null || Array.isArray(change)) {
    throw new TypeError("apply_patch change must be an object");
  }
  const value = change as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!new Set(["relativePath", "expectedSha256", "find", "replace"]).has(key)) {
      throw new TypeError(`unknown apply_patch field: ${key}`);
    }
  }
  if (typeof value.relativePath !== "string" || value.relativePath.length === 0) throw new TypeError("relativePath must be a non-empty string");
  if (typeof value.expectedSha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.expectedSha256)) throw new TypeError("expectedSha256 must be a sha256 digest");
  if (typeof value.find !== "string" || value.find.length === 0) throw new TypeError("find must be a non-empty string");
  if (typeof value.replace !== "string") throw new TypeError("replace must be a string");
  return { relativePath: value.relativePath, expectedSha256: value.expectedSha256 as `sha256:${string}`, find: value.find, replace: value.replace };
}

function planPatch(
  input: ApplyPatchInput,
  resolver: WorkspacePathResolver,
  maxPostimageBytes: number,
  signal: AbortSignal,
): readonly PlannedPatchFile[] {
  const planned = input.changes.map((change) => planChange(change, resolver, maxPostimageBytes, signal));
  assertUniquePreimages(planned.map(({ preimage }) => preimage));
  return planned;
}

function planChange(
  change: PatchChange,
  resolver: WorkspacePathResolver,
  maxPostimageBytes: number,
  signal: AbortSignal,
): PlannedPatchFile {
  const preimage = resolver.snapshotPatchPreimage(change.relativePath, signal);
  if (preimage.sha256 !== change.expectedSha256) {
    throw new PatchPlanningError("preimage_mismatch", `preimage mismatch for ${change.relativePath}`, change.relativePath);
  }
  const text = decodeUtf8(preimage.bytes);
  if (text.startsWith("\uFEFF")) {
    throw new PatchPlanningError("bom_not_allowed", "BOM is not allowed", change.relativePath);
  }
  if (text.includes("\0")) {
    throw new PatchPlanningError("binary_not_allowed", "NUL bytes are not allowed", change.relativePath);
  }
  const matches = text.split(change.find).length - 1;
  if (matches === 0) {
    throw new PatchPlanningError("find_not_found", "find text was not found", change.relativePath);
  }
  if (matches > 1) {
    throw new PatchPlanningError("find_not_unique", "find text must match exactly once", change.relativePath);
  }
  const postText = text.replace(change.find, change.replace);
  const postBytes = Buffer.from(postText, "utf8");
  if (postBytes.byteLength > maxPostimageBytes) {
    throw new PatchPlanningError("postimage_too_large", "postimage exceeds the configured byte limit", change.relativePath);
  }
  return {
    change,
    preimage,
    originalBytes: Buffer.from(preimage.bytes),
    postBytes,
    postimageSha256: sha256(postBytes),
  };
}

function assertUniquePreimages(preimages: readonly PatchPreimage[]): void {
  const seenRelative = new Set<string>();
  const seenRealPath = new Set<string>();
  const seenIdentity = new Set<string>();
  for (const preimage of preimages) {
    const identity = `${preimage.device}:${preimage.inode}`;
    if (seenRelative.has(preimage.relativePath) || seenRealPath.has(preimage.realPath) || seenIdentity.has(identity)) {
      throw new PatchPlanningError("duplicate_target", "apply_patch changes must not target the same file more than once", preimage.relativePath);
    }
    seenRelative.add(preimage.relativePath);
    seenRealPath.add(preimage.realPath);
    seenIdentity.add(identity);
  }
}

function patchPreconditions(preimage: PatchPreimage) {
  return {
    kind: "workspace_patch_preimage",
    relativePath: preimage.relativePath,
    realPath: preimage.realPath,
    sha256: preimage.sha256,
    sizeBytes: preimage.sizeBytes,
    device: preimage.device,
    inode: preimage.inode,
    mode: preimage.mode,
    uid: preimage.uid,
    gid: preimage.gid,
    newline: preimage.newline,
  };
}

function preserveMetadata(filePath: string, preimage: PatchPreimage): { readonly preserved: readonly string[]; readonly notVerified: readonly string[] } {
  const preserved = ["mode"];
  const notVerified: string[] = [];
  chmodSync(filePath, preimage.mode);
  try {
    chownSync(filePath, Number(preimage.uid), Number(preimage.gid));
    preserved.push("owner", "group");
  } catch {
    notVerified.push("owner", "group");
  }
  return { preserved, notVerified };
}

function failedBeforeCommit(plan: readonly PlannedPatchFile[], failed: PlannedPatchFile, error: unknown) {
  return {
    status: "failed_before_commit",
    files: plan.map((file) => file === failed ? failedResult(file) : notStartedResult(file)),
    error: errorDetails(error, failed.preimage.relativePath),
  };
}

function partialResult(
  plan: readonly PlannedPatchFile[],
  committed: readonly CommittedPatchFile[],
  failed: PlannedPatchFile,
  error: unknown,
  resolver: WorkspacePathResolver,
  signal: AbortSignal,
) {
  const rolledBack = rollbackCommitted(committed, resolver, signal);
  const rollbackByPath = new Map(rolledBack.map((result) => [result.relativePath, result]));
  return {
    status: "partially_applied",
    files: plan.map((file) => {
      const rollback = rollbackByPath.get(file.preimage.relativePath);
      if (rollback) return rollback;
      if (file === failed) return failedResult(file);
      return notStartedResult(file);
    }),
    error: errorDetails(error, failed.preimage.relativePath),
  };
}

function rollbackCommitted(
  committed: readonly CommittedPatchFile[],
  resolver: WorkspacePathResolver,
  signal: AbortSignal,
): readonly PatchFileResult[] {
  const results: PatchFileResult[] = [];
  for (const file of [...committed].reverse()) {
    let tempPath: string | null = null;
    try {
      const current = resolver.snapshotPatchPreimage(file.change.relativePath, signal);
      if (current.realPath !== file.preimage.realPath || current.sha256 !== file.postimageSha256) {
        results.push(rollbackFailedResult(file));
        continue;
      }
      tempPath = tempPathFor(file.preimage.absolutePath, results.length);
      writeFullFile(tempPath, file.originalBytes);
      const metadata = preserveMetadata(tempPath, file.preimage);
      syncFile(tempPath);
      const rechecked = resolver.snapshotPatchPreimage(file.change.relativePath, signal);
      if (rechecked.realPath !== file.preimage.realPath || rechecked.sha256 !== file.postimageSha256) {
        rmSync(tempPath, { force: true });
        tempPath = null;
        results.push(rollbackFailedResult(file));
        continue;
      }
      renameSync(tempPath, file.preimage.absolutePath);
      tempPath = null;
      syncDirectory(path.dirname(file.preimage.absolutePath));
      results.push({
        relativePath: file.preimage.relativePath,
        outcome: "rolled_back_with_metadata_limits",
        preimageSha256: file.preimage.sha256,
        postimageSha256: file.postimageSha256,
        metadataPreserved: metadata.preserved,
        metadataNotVerified: metadata.notVerified,
      });
    } catch {
      if (tempPath) {
        rmSync(tempPath, { force: true });
      }
      results.push(rollbackFailedResult(file));
    }
  }
  return results;
}

function committedResult(file: CommittedPatchFile): PatchFileResult {
  return {
    relativePath: file.preimage.relativePath,
    outcome: "committed",
    preimageSha256: file.preimage.sha256,
    postimageSha256: file.postimageSha256,
    metadataPreserved: file.metadata.preserved,
    metadataNotVerified: file.metadata.notVerified,
  };
}

function failedResult(file: PlannedPatchFile): PatchFileResult {
  return {
    relativePath: file.preimage.relativePath,
    outcome: "failed",
    preimageSha256: file.preimage.sha256,
    postimageSha256: file.postimageSha256,
    metadataPreserved: [],
    metadataNotVerified: [],
  };
}

function notStartedResult(file: PlannedPatchFile): PatchFileResult {
  return {
    relativePath: file.preimage.relativePath,
    outcome: "not_started",
    preimageSha256: file.preimage.sha256,
    postimageSha256: file.postimageSha256,
    metadataPreserved: [],
    metadataNotVerified: [],
  };
}

function rollbackFailedResult(file: CommittedPatchFile): PatchFileResult {
  return {
    relativePath: file.preimage.relativePath,
    outcome: "rollback_failed",
    preimageSha256: file.preimage.sha256,
    postimageSha256: file.postimageSha256,
    metadataPreserved: file.metadata.preserved,
    metadataNotVerified: file.metadata.notVerified,
  };
}

function errorDetails(error: unknown, pathValue: string) {
  if (error instanceof PatchPlanningError) {
    return { code: error.code, path: error.path ?? pathValue, message: error.message };
  }
  if (error instanceof WorkspacePathResolutionError) {
    return { code: error.code, path: pathValue, message: error.message };
  }
  return { code: "patch_failed", path: pathValue, message: error instanceof Error ? error.message : "Patch failed" };
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function tempPathFor(filePath: string, index: number): string {
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${index}.tmp`);
}

function writeFullFile(filePath: string, bytes: Uint8Array): void {
  const fd = openSync(filePath, "wx", 0o600);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
  } finally {
    closeSync(fd);
  }
}

function syncFile(filePath: string): void {
  const fd = openSync(filePath, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncDirectory(directoryPath: string): void {
  const fd = openSync(directoryPath, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function sha256(bytes: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function asJson(value: unknown): JsonValue {
  return value as JsonValue;
}

class PatchPlanningError extends Error {
  readonly code: string;
  readonly path: string | null;

  constructor(code: string, message: string, pathValue: string | null = null) {
    super(message);
    this.name = "PatchPlanningError";
    this.code = code;
    this.path = pathValue;
  }
}
