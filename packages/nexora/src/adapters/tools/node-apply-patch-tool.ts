import { createHash, randomUUID } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import path from "node:path";

import type { JsonObject, JsonValue, JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition, type ToolExecutionContext, type ToolIntentBinding } from "../../application/tools/tool-registry.js";
import { ToolExecutionFailedError, ToolExecutionUncertainError } from "../../application/tools/tool-execution-envelope.js";
import { NodePatchTempRegistry, syncPatchDirectory, type PatchRecordOperation, type PatchRegistryHooks, type PatchTempRecord } from "./node-patch-temp-registry.js";
import { WorkspacePathResolutionError, WorkspacePathResolver, type PatchPreimage, type ResolvedAbsentWorkspacePath, type ResolvedWorkspaceDirectory, type WorkspaceFileIdentity } from "./workspace-path-resolver.js";

export interface NodeApplyPatchToolOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly maxFileBytes?: number;
  readonly maxPostimageBytes?: number;
  readonly timeoutMs?: number;
  readonly outputLimits?: JsonValueLimits;
  readonly hooks?: NodeApplyPatchToolHooks;
}

export interface PatchHookTarget {
  readonly relativePath: string;
  readonly index: number;
  readonly op?: PatchRecordOperation;
  readonly destinationPath?: string;
}

export interface NodeApplyPatchToolHooks extends PatchRegistryHooks {
  beforeCommit?(planned: PatchHookTarget): void;
  beforePublish?(planned: PatchHookTarget): void;
  afterCommit?(planned: PatchHookTarget): void;
  beforeRollbackPublish?(planned: PatchHookTarget): void;
  beforeDirectorySync?(value: { readonly directory: string; readonly phase: "preflight" | "published" | "rollback" }): void;
}

type Sha256 = `sha256:${string}`;

interface UpdateChange {
  readonly op?: "update";
  readonly relativePath: string;
  readonly expectedSha256: Sha256;
  readonly find: string;
  readonly replace: string;
}
interface CreateChange {
  readonly op: "create";
  readonly relativePath: string;
  readonly content: string;
}
interface DeleteChange {
  readonly op: "delete";
  readonly relativePath: string;
  readonly expectedSha256: Sha256;
}
interface MoveChange {
  readonly op: "move";
  readonly relativePath: string;
  readonly expectedSha256: Sha256;
  readonly destinationPath: string;
}
type PatchChange = UpdateChange | CreateChange | DeleteChange | MoveChange;
interface ApplyPatchInput { readonly changes: readonly PatchChange[] }

interface PlannedUpdate {
  readonly op: "update";
  readonly change: UpdateChange;
  readonly preimage: PatchPreimage;
  readonly parent: ResolvedWorkspaceDirectory;
  readonly originalBytes: Uint8Array;
  readonly postBytes: Uint8Array;
  readonly postimageSha256: Sha256;
}
interface PlannedCreate {
  readonly op: "create";
  readonly change: CreateChange;
  readonly absent: ResolvedAbsentWorkspacePath;
  readonly parent: ResolvedWorkspaceDirectory;
  readonly postBytes: Uint8Array;
  readonly postimageSha256: Sha256;
}
interface PlannedDelete {
  readonly op: "delete";
  readonly change: DeleteChange;
  readonly preimage: PatchPreimage;
  readonly parent: ResolvedWorkspaceDirectory;
  readonly originalBytes: Uint8Array;
}
interface PlannedMove {
  readonly op: "move";
  readonly change: MoveChange;
  readonly preimage: PatchPreimage;
  readonly sourceParent: ResolvedWorkspaceDirectory;
  readonly destinationAbsent: ResolvedAbsentWorkspacePath;
  readonly destinationParent: ResolvedWorkspaceDirectory;
}
type PlannedChange = PlannedUpdate | PlannedCreate | PlannedDelete | PlannedMove;

interface CommittedChange {
  readonly index: number;
  readonly planned: PlannedChange;
  readonly publishedIdentity: WorkspaceFileIdentity;
  readonly record: PatchTempRecord;
}
interface PatchFileResult {
  readonly op: PatchRecordOperation;
  readonly relativePath: string;
  readonly destinationPath?: string;
  readonly outcome: "committed" | "failed" | "not_started" | "rolled_back_with_metadata_limits" | "rollback_failed";
  readonly preimageSha256: string;
  readonly postimageSha256: string;
  readonly operationId?: string;
  readonly metadataPreserved: readonly string[];
  readonly metadataNotVerified: readonly string[];
}
interface RollbackSnapshot {
  readonly target: { readonly realPath: string } & WorkspaceFileIdentity;
  readonly bytes: Uint8Array;
  readonly sha256: Sha256;
}

const defaultMaxFileBytes = 512 * 1024;
const maxPatchChanges = 16;
const metadataLoss = Object.freeze(["acl", "xattr", "timestamps", "windowsSecurityDescriptor"]);
const preservedMetadata = Object.freeze(["posixModeBits", "posixOwnership"]);
const defaultOutputLimits: JsonValueLimits = Object.freeze({
  maxDepth: 8, maxArrayItems: 32, maxObjectEntries: 16, maxStringBytes: 8_192, maxNodes: 1_024, maxTotalBytes: 64 * 1024,
});

export function createNodeApplyPatchTool(options: NodeApplyPatchToolOptions): ToolDefinition<ApplyPatchInput> {
  const maxFileBytes = options.maxFileBytes ?? defaultMaxFileBytes;
  const maxPostimageBytes = options.maxPostimageBytes ?? maxFileBytes;
  if (!Number.isSafeInteger(maxPostimageBytes) || maxPostimageBytes < 1) throw new RangeError("maxPostimageBytes must be a positive safe integer");
  const resolver = new WorkspacePathResolver({ workspaceRoot: options.workspaceRoot, ...(options.cwd ? { cwd: options.cwd } : {}), maxFileBytes });
  const rollbackResolver = new WorkspacePathResolver({ workspaceRoot: options.workspaceRoot, ...(options.cwd ? { cwd: options.cwd } : {}), maxFileBytes: Math.max(maxFileBytes, maxPostimageBytes) });
  const registry = new NodePatchTempRegistry(options.workspaceRoot, Math.max(maxFileBytes, maxPostimageBytes), options.hooks);
  const prepare = (input: ApplyPatchInput, signal: AbortSignal): ToolIntentBinding => {
    const plan = planPatch(parsePatchInput(input), resolver, maxFileBytes, maxPostimageBytes, signal);
    let consumed = false;
    return {
      preconditions: {
        kind: "workspace_patch_preimages", metadataLoss: [...metadataLoss],
        files: plan.map((planned) => plannedPreconditions(planned)),
      },
      metadataLoss,
      revalidate(signal) { revalidatePlan(plan, resolver, signal); },
      async execute(context) {
        if (!context.metadataLossApproved) throw failed("metadata_loss_approval_required", { status: "failed_before_commit", files: [], error: { code: "metadata_loss_approval_required", metadataLoss: [...metadataLoss] } });
        if (consumed) throw failed("patch_binding_consumed", { status: "failed_before_commit", files: [], error: { code: "patch_binding_consumed" } });
        consumed = true;
        return executePlan(plan, resolver, rollbackResolver, registry, options.hooks, context);
      },
    };
  };
  return {
    name: "apply_patch", description: "Apply atomic workspace patches that update, create, delete, or move/rename files with preimage hash checks", revision: "node-apply-patch:v3",
    input: { schema: patchSchema, parse: parsePatchInput }, concurrency: "exclusive", sideEffect: "write",
    // Every update/delete/move carries an expected preimage hash and create/move
    // assert an absent target, so re-running a committed patch fails validation.
    duplicateExecutionGuard: "preimage",
    backend: { kind: "file", revision: "node-file-patch:v2" }, outputLimits: options.outputLimits ?? defaultOutputLimits,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    prepareIntentBinding(input, { signal }) { return prepare(input, signal); },
    async execute(input, context) {
      try { return await prepare(input, context.signal).execute!(context); } catch (error) {
        if (error instanceof ToolExecutionFailedError || error instanceof ToolExecutionUncertainError) throw error;
        throw failed(errorCode(error), { status: "failed_before_commit", files: [], error: errorDetails(error) });
      }
    },
  };
}

async function executePlan(plan: readonly PlannedChange[], resolver: WorkspacePathResolver, rollbackResolver: WorkspacePathResolver, registry: NodePatchTempRegistry, hooks: NodeApplyPatchToolHooks | undefined, { signal }: ToolExecutionContext): Promise<JsonValue> {
  const committed: CommittedChange[] = [];
  let attempted: PlannedChange | undefined;
  let pendingOperationId: string | undefined;
  let uncertain = false;
  try {
    revalidatePlan(plan, resolver, signal);
    // Every parent must support directory sync before the first target mutation.
    for (const directory of uniqueDirectories(plan.flatMap(directoryTargets))) {
      signal.throwIfAborted();
      hooks?.beforeDirectorySync?.({ directory: directory.absolutePath, phase: "preflight" });
      syncPatchDirectory(directory.absolutePath);
    }
    for (const [index, planned] of plan.entries()) {
      attempted = planned;
      pendingOperationId = undefined;
      signal.throwIfAborted();
      hooks?.beforeCommit?.(hookTarget(planned, index));
      revalidateChange(planned, resolver, signal);
      pendingOperationId = randomUUID();
      let publishedIdentity: WorkspaceFileIdentity;
      let record: PatchTempRecord;
      if (planned.op === "update") {
        record = registry.reserve(planned.preimage, planned.postimageSha256, pendingOperationId);
        record = registry.writeTemp(record, planned.postBytes);
        hooks?.beforePublish?.(hookTarget(planned, index));
        revalidateChange(planned, resolver, signal);
        publishedIdentity = registry.assertPublishable(record);
        signal.throwIfAborted();
        try { renameSync(record.temporaryPath, planned.preimage.absolutePath); } catch (error) { uncertain = true; throw error; }
        committed.push({ index, planned, publishedIdentity, record });
      } else if (planned.op === "create") {
        record = registry.reserveCreate(planned.absent.relativePath, planned.postimageSha256, pendingOperationId);
        record = registry.writeTemp(record, planned.postBytes);
        hooks?.beforePublish?.(hookTarget(planned, index));
        revalidateChange(planned, resolver, signal);
        publishedIdentity = registry.assertPublishable(record);
        if (record.targetPath !== planned.absent.realPath) throw new Error("Created target path changed before publication");
        signal.throwIfAborted();
        try { renameSync(record.temporaryPath, record.targetPath); } catch (error) { uncertain = true; throw error; }
        committed.push({ index, planned, publishedIdentity, record });
      } else if (planned.op === "delete") {
        record = registry.reserveDelete(planned.preimage, pendingOperationId);
        record = registry.writeTemp(record, planned.originalBytes);
        hooks?.beforePublish?.(hookTarget(planned, index));
        revalidateChange(planned, resolver, signal);
        registry.assertPublishable(record);
        publishedIdentity = identityOfPreimage(planned.preimage);
        signal.throwIfAborted();
        try { unlinkSync(planned.preimage.absolutePath); } catch (error) { uncertain = true; throw error; }
        committed.push({ index, planned, publishedIdentity, record });
      } else {
        record = registry.reserveMove(planned.preimage, planned.destinationAbsent.relativePath, pendingOperationId);
        hooks?.beforePublish?.(hookTarget(planned, index));
        revalidateChange(planned, resolver, signal);
        publishedIdentity = registry.assertPublishable(record);
        if (record.destinationPath !== planned.destinationAbsent.realPath) throw new Error("Move destination path changed before publication");
        signal.throwIfAborted();
        try { renameSync(planned.preimage.absolutePath, planned.destinationAbsent.realPath); } catch (error) { uncertain = true; throw error; }
        committed.push({ index, planned, publishedIdentity, record });
      }
      uncertain = true;
      registry.afterPublish(record);
      for (const directory of uniqueDirectories(directoryTargets(planned))) {
        hooks?.beforeDirectorySync?.({ directory: directory.absolutePath, phase: "published" });
        syncPatchDirectory(directory.absolutePath);
      }
      registry.clear(record);
      uncertain = false;
      pendingOperationId = undefined;
      hooks?.afterCommit?.(hookTarget(planned, index));
    }
    return asJson({ status: "committed", files: committed.map((file) => result(file.planned, "committed", file.record.operationId)) });
  } catch (error) {
    const cleanup: string[] = [];
    if (pendingOperationId && !committed.some((file) => file.record.operationId === pendingOperationId)) {
      try { registry.recover(pendingOperationId); } catch { cleanup.push(pendingOperationId); }
    }
    const rollbacks = new Map<number, PatchFileResult>();
    // Cancellation stops new commits, not the safety cleanup of already-published changes.
    for (const [reverseIndex, file] of [...committed].reverse().entries()) {
      let rollbackOperationId: string | undefined;
      try {
        const target = hookTarget(file.planned, reverseIndex);
        if (file.planned.op === "update") {
          const planned = file.planned;
          const current = rollbackResolver.snapshotPatchPreimage(planned.change.relativePath);
          assertPublished(current, planned, file.publishedIdentity);
          rollbackOperationId = randomUUID();
          let rollbackRecord = registry.reserve(current, planned.preimage.sha256, rollbackOperationId);
          rollbackRecord = registry.writeTemp(rollbackRecord, planned.originalBytes);
          hooks?.beforeRollbackPublish?.(target);
          resolver.revalidateResolvedDirectory(planned.parent);
          assertPublished(rollbackResolver.snapshotPatchPreimage(planned.change.relativePath), planned, file.publishedIdentity);
          const restoredIdentity = registry.assertPublishable(rollbackRecord);
          try { renameSync(rollbackRecord.temporaryPath, planned.preimage.absolutePath); } catch (renameError) { uncertain = true; throw renameError; }
          try {
            hooks?.beforeDirectorySync?.({ directory: planned.parent.absolutePath, phase: "rollback" });
            syncPatchDirectory(planned.parent.absolutePath);
            registry.clear(rollbackRecord);
            registry.clearAfterRollback(file.record, restoredIdentity);
          } catch (syncError) { uncertain = true; throw syncError; }
          rollbacks.set(file.index, result(planned, "rolled_back_with_metadata_limits", file.record.operationId));
        } else if (file.planned.op === "create") {
          const planned = file.planned;
          const current = snapshotRollbackFile(rollbackResolver, planned.change.relativePath);
          assertRollbackSnapshot(current, planned.absent.realPath, file.publishedIdentity, planned.postimageSha256, "Rollback refused because the created file inode, content or metadata changed");
          hooks?.beforeRollbackPublish?.(target);
          resolver.revalidateResolvedDirectory(planned.parent);
          const recheck = snapshotRollbackFile(rollbackResolver, planned.change.relativePath);
          assertRollbackSnapshot(recheck, planned.absent.realPath, file.publishedIdentity, planned.postimageSha256, "Rollback refused because the created file inode, content or metadata changed");
          try { unlinkSync(planned.absent.realPath); } catch (unlinkError) { uncertain = true; throw unlinkError; }
          try {
            hooks?.beforeDirectorySync?.({ directory: planned.parent.absolutePath, phase: "rollback" });
            syncPatchDirectory(planned.parent.absolutePath);
            registry.clearAfterRollback(file.record);
          } catch (syncError) { uncertain = true; throw syncError; }
          rollbacks.set(file.index, result(planned, "rolled_back_with_metadata_limits", file.record.operationId));
        } else if (file.planned.op === "delete") {
          const planned = file.planned;
          rollbackResolver.resolveAbsent(planned.change.relativePath);
          rollbackOperationId = randomUUID();
          let rollbackRecord = registry.reserveCreate(planned.preimage.relativePath, planned.preimage.sha256, rollbackOperationId, identityOfPreimage(planned.preimage));
          rollbackRecord = registry.writeTemp(rollbackRecord, planned.originalBytes);
          hooks?.beforeRollbackPublish?.(target);
          resolver.revalidateResolvedDirectory(planned.parent);
          rollbackResolver.resolveAbsent(planned.change.relativePath);
          const restoredIdentity = registry.assertPublishable(rollbackRecord);
          try { renameSync(rollbackRecord.temporaryPath, planned.preimage.absolutePath); } catch (renameError) { uncertain = true; throw renameError; }
          try {
            hooks?.beforeDirectorySync?.({ directory: planned.parent.absolutePath, phase: "rollback" });
            syncPatchDirectory(planned.parent.absolutePath);
            registry.clear(rollbackRecord);
            registry.clearAfterRollback(file.record, restoredIdentity);
          } catch (syncError) { uncertain = true; throw syncError; }
          rollbacks.set(file.index, result(planned, "rolled_back_with_metadata_limits", file.record.operationId));
        } else {
          const planned = file.planned;
          const current = snapshotRollbackFile(rollbackResolver, planned.change.destinationPath);
          assertRollbackSnapshot(current, planned.destinationAbsent.realPath, file.publishedIdentity, planned.preimage.sha256, "Rollback refused because the moved inode, content or metadata changed");
          rollbackResolver.resolveAbsent(planned.change.relativePath);
          hooks?.beforeRollbackPublish?.(target);
          resolver.revalidateResolvedDirectory(planned.sourceParent);
          resolver.revalidateResolvedDirectory(planned.destinationParent);
          const recheck = snapshotRollbackFile(rollbackResolver, planned.change.destinationPath);
          assertRollbackSnapshot(recheck, planned.destinationAbsent.realPath, file.publishedIdentity, planned.preimage.sha256, "Rollback refused because the moved inode, content or metadata changed");
          rollbackResolver.resolveAbsent(planned.change.relativePath);
          try { renameSync(planned.destinationAbsent.realPath, planned.preimage.absolutePath); } catch (renameError) { uncertain = true; throw renameError; }
          try {
            for (const directory of uniqueDirectories([planned.sourceParent, planned.destinationParent])) {
              hooks?.beforeDirectorySync?.({ directory: directory.absolutePath, phase: "rollback" });
              syncPatchDirectory(directory.absolutePath);
            }
            registry.clearAfterRollback(file.record, file.publishedIdentity);
          } catch (syncError) { uncertain = true; throw syncError; }
          rollbacks.set(file.index, result(planned, "rolled_back_with_metadata_limits", file.record.operationId));
        }
      } catch {
        if (rollbackOperationId) {
          try { registry.recover(rollbackOperationId); } catch { cleanup.push(rollbackOperationId); }
        }
        try { if (registry.read(file.record.operationId)) cleanup.push(file.record.operationId); } catch { cleanup.push(file.record.operationId); }
        rollbacks.set(file.index, result(file.planned, "rollback_failed", file.record.operationId));
      }
    }
    const output = asJson({
      status: committed.length > 0 ? "partially_applied" : uncertain ? "uncertain" : "failed_before_commit",
      files: plan.map((planned, index) => rollbacks.get(index) ?? result(planned, planned === attempted ? "failed" : "not_started", planned === attempted ? pendingOperationId : undefined)),
      error: errorDetails(error), ...(cleanup.length > 0 ? { recoveryRequired: cleanup } : {}),
    });
    if (uncertain) throw new ToolExecutionUncertainError("patch_durability_uncertain", output);
    throw failed(committed.length > 0 ? "patch_partially_applied" : errorCode(error), output);
  }
}

function assertPublished(current: PatchPreimage, planned: PlannedUpdate, expected: WorkspaceFileIdentity): void {
  if (current.realPath !== planned.preimage.realPath || current.sha256 !== planned.postimageSha256 || current.device !== expected.device || current.inode !== expected.inode || current.mode !== expected.mode || current.uid !== expected.uid || current.gid !== expected.gid) {
    throw new Error("Rollback refused because the published inode, content or metadata changed");
  }
}

function assertRollbackSnapshot(current: RollbackSnapshot, expectedRealPath: string, expected: WorkspaceFileIdentity, expectedSha256: Sha256, message: string): void {
  if (current.target.realPath !== expectedRealPath || current.sha256 !== expectedSha256 || current.target.device !== expected.device || current.target.inode !== expected.inode || current.target.mode !== expected.mode || current.target.uid !== expected.uid || current.target.gid !== expected.gid) {
    throw new Error(message);
  }
}

function snapshotRollbackFile(resolver: WorkspacePathResolver, inputPath: string): RollbackSnapshot {
  const target = resolver.snapshotResolvedFile(inputPath);
  const bytes = resolver.readResolvedFile(target);
  return { target, bytes, sha256: sha256(bytes) };
}

const digestSchema = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
const relativePathSchema = { type: "string", minLength: 1 };
const patchSchema = Object.freeze({
  type: "object", properties: { changes: { type: "array", minItems: 1, maxItems: maxPatchChanges, items: {
    type: "object",
    properties: {
      op: { enum: ["update", "create", "delete", "move"] },
      relativePath: relativePathSchema,
      expectedSha256: digestSchema,
      find: { type: "string", minLength: 1 },
      replace: { type: "string" },
      content: { type: "string" },
      destinationPath: relativePathSchema,
    },
    additionalProperties: false,
    oneOf: [
      {
        properties: { op: { const: "update" }, relativePath: relativePathSchema, expectedSha256: digestSchema, find: { type: "string", minLength: 1 }, replace: { type: "string" } },
        required: ["relativePath", "expectedSha256", "find", "replace"], additionalProperties: false,
      },
      {
        properties: { op: { const: "create" }, relativePath: relativePathSchema, content: { type: "string" } },
        required: ["op", "relativePath", "content"], additionalProperties: false,
      },
      {
        properties: { op: { const: "delete" }, relativePath: relativePathSchema, expectedSha256: digestSchema },
        required: ["op", "relativePath", "expectedSha256"], additionalProperties: false,
      },
      {
        properties: { op: { const: "move" }, relativePath: relativePathSchema, expectedSha256: digestSchema, destinationPath: relativePathSchema },
        required: ["op", "relativePath", "expectedSha256", "destinationPath"], additionalProperties: false,
      },
    ],
  } } }, required: ["changes"], additionalProperties: false,
}) as JsonObject;

function parsePatchInput(input: unknown): ApplyPatchInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("apply_patch input must be an object");
  if (Object.keys(input).some((key) => key !== "changes")) throw new TypeError("unknown apply_patch input field");
  const changes = (input as { readonly changes?: unknown }).changes;
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > maxPatchChanges) throw new TypeError(`apply_patch changes must contain between 1 and ${maxPatchChanges} changes`);
  return { changes: changes.map(parsePatchChange) };
}

function parsePatchChange(change: unknown): PatchChange {
  if (typeof change !== "object" || change === null || Array.isArray(change)) throw new TypeError("apply_patch change must be an object");
  const value = change as Record<string, unknown>;
  const op = value.op === undefined ? "update" : value.op;
  if (op !== "update" && op !== "create" && op !== "delete" && op !== "move") throw new TypeError("apply_patch change op must be update, create, delete or move");
  if (typeof value.relativePath !== "string" || value.relativePath.length === 0) throw new TypeError("relativePath must be a non-empty string");
  if (op === "update") {
    if (Object.keys(value).some((key) => !["op", "relativePath", "expectedSha256", "find", "replace"].includes(key))) throw new TypeError("unknown apply_patch change field");
    if (typeof value.expectedSha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.expectedSha256)) throw new TypeError("expectedSha256 must be a sha256 digest");
    if (typeof value.find !== "string" || value.find.length === 0) throw new TypeError("find must be a non-empty string");
    if (typeof value.replace !== "string") throw new TypeError("replace must be a string");
    return { op: "update", relativePath: value.relativePath, expectedSha256: value.expectedSha256 as Sha256, find: value.find, replace: value.replace };
  }
  if (op === "create") {
    if (Object.keys(value).some((key) => !["op", "relativePath", "content"].includes(key))) throw new TypeError("unknown apply_patch change field");
    if (typeof value.content !== "string") throw new TypeError("content must be a string");
    return { op: "create", relativePath: value.relativePath, content: value.content };
  }
  if (op === "delete") {
    if (Object.keys(value).some((key) => !["op", "relativePath", "expectedSha256"].includes(key))) throw new TypeError("unknown apply_patch change field");
    if (typeof value.expectedSha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.expectedSha256)) throw new TypeError("expectedSha256 must be a sha256 digest");
    return { op: "delete", relativePath: value.relativePath, expectedSha256: value.expectedSha256 as Sha256 };
  }
  if (Object.keys(value).some((key) => !["op", "relativePath", "expectedSha256", "destinationPath"].includes(key))) throw new TypeError("unknown apply_patch change field");
  if (typeof value.expectedSha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.expectedSha256)) throw new TypeError("expectedSha256 must be a sha256 digest");
  if (typeof value.destinationPath !== "string" || value.destinationPath.length === 0) throw new TypeError("destinationPath must be a non-empty string");
  return { op: "move", relativePath: value.relativePath, expectedSha256: value.expectedSha256 as Sha256, destinationPath: value.destinationPath };
}

function planPatch(input: ApplyPatchInput, resolver: WorkspacePathResolver, maxFileBytes: number, maxPostimageBytes: number, signal: AbortSignal): readonly PlannedChange[] {
  const seenPaths = new Set<string>();
  const seenInodes = new Set<string>();
  return input.changes.map((change) => {
    const op = change.op ?? "update";
    if (op === "create") {
      const create = change as CreateChange;
      const postBytes = encodeCreateContent(create.content, maxFileBytes, maxPostimageBytes);
      const postimageSha256 = sha256(postBytes);
      let absent: ResolvedAbsentWorkspacePath;
      try { absent = resolver.resolveAbsent(create.relativePath, signal); } catch (error) { throw mapParentNotFound(error, create.relativePath); }
      if (seenPaths.has(absent.relativePath)) throw new PatchPlanningError("duplicate_target", "apply_patch targets the same path more than once");
      let parent: ResolvedWorkspaceDirectory;
      try { parent = resolver.snapshotResolvedDirectory(path.dirname(create.relativePath), signal); } catch (error) { throw mapParentNotFound(error, create.relativePath); }
      if (parent.realPath !== path.dirname(absent.realPath)) throw new PatchPlanningError("path_changed", "create parent directory changed");
      seenPaths.add(absent.relativePath);
      return { op: "create", change: create, absent, parent, postBytes, postimageSha256 };
    }
    const existing = change as UpdateChange | DeleteChange | MoveChange;
    const preimage = resolver.snapshotPatchPreimage(existing.relativePath, signal);
    const inodeKey = `${preimage.device}:${preimage.inode}`;
    if (seenPaths.has(preimage.relativePath) || seenInodes.has(inodeKey)) throw new PatchPlanningError("duplicate_target", "apply_patch targets the same inode more than once");
    seenPaths.add(preimage.relativePath);
    seenInodes.add(inodeKey);
    if (preimage.sha256 !== existing.expectedSha256) throw new PatchPlanningError("preimage_mismatch", `preimage mismatch for ${existing.relativePath}`);
    if (op === "delete") {
      validateExistingText(preimage.bytes);
      const parent = resolver.snapshotResolvedDirectory(path.dirname(existing.relativePath), signal);
      return { op: "delete", change: existing as DeleteChange, preimage, parent, originalBytes: preimage.bytes };
    }
    if (op === "move") {
      const move = existing as MoveChange;
      validateExistingText(preimage.bytes);
      const sourceParent = resolver.snapshotResolvedDirectory(path.dirname(move.relativePath), signal);
      let destinationAbsent: ResolvedAbsentWorkspacePath;
      try { destinationAbsent = resolver.resolveAbsent(move.destinationPath, signal); } catch (error) { throw mapParentNotFound(error, move.destinationPath); }
      if (seenPaths.has(destinationAbsent.relativePath)) throw new PatchPlanningError("duplicate_target", "apply_patch move destination conflicts with another change");
      let destinationParent: ResolvedWorkspaceDirectory;
      try { destinationParent = resolver.snapshotResolvedDirectory(path.dirname(move.destinationPath), signal); } catch (error) { throw mapParentNotFound(error, move.destinationPath); }
      if (destinationParent.realPath !== path.dirname(destinationAbsent.realPath)) throw new PatchPlanningError("path_changed", "move destination parent directory changed");
      seenPaths.add(destinationAbsent.relativePath);
      return { op: "move", change: move, preimage, sourceParent, destinationAbsent, destinationParent };
    }
    const update = existing as UpdateChange;
    const text = validateExistingText(preimage.bytes);
    const bytes = preimage.bytes;
    // A CRLF hunk can consume at most twice the bounded UTF-8 pre/postimage bytes.
    if (Buffer.byteLength(update.find) > bytes.length * 2 || Buffer.byteLength(update.replace) > maxPostimageBytes * 2) throw new PatchPlanningError("postimage_too_large", "hunk exceeds the configured byte limit");
    const find = normalizeHunk(update.find);
    const replace = normalizeHunk(update.replace);
    const normalized = preimage.newline === "crlf" ? text.replaceAll("\r\n", "\n") : text;
    const first = normalized.indexOf(find);
    if (first < 0) throw new PatchPlanningError("find_not_found", "find text was not found");
    if (normalized.indexOf(find, first + find.length) >= 0) throw new PatchPlanningError("find_not_unique", "find text must match exactly once");
    const predicted = Buffer.byteLength(normalized) - Buffer.byteLength(find) + Buffer.byteLength(replace) +
      (preimage.newline === "crlf" ? countLineFeeds(normalized) - countLineFeeds(find) + countLineFeeds(replace) : 0);
    if (predicted > maxPostimageBytes) throw new PatchPlanningError("postimage_too_large", "postimage exceeds the configured byte limit");
    // Concatenation, unlike String.replace, treats $&, $$, $`, and $' literally.
    const postNormalized = `${normalized.slice(0, first)}${replace}${normalized.slice(first + find.length)}`;
    const postText = preimage.newline === "crlf" ? postNormalized.replaceAll("\n", "\r\n") : postNormalized;
    if (postText.startsWith("\uFEFF")) throw new PatchPlanningError("bom_not_allowed", "replacement would introduce a BOM");
    const postBytes = Buffer.from(postText, "utf8");
    if (postBytes.length !== predicted) throw new PatchPlanningError("postimage_size_mismatch", "postimage byte prediction failed");
    const parent = resolver.snapshotResolvedDirectory(path.dirname(update.relativePath), signal);
    return { op: "update", change: update, preimage, parent, originalBytes: bytes, postBytes, postimageSha256: sha256(postBytes) };
  });
}

function validateExistingText(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new PatchPlanningError("bom_not_allowed", "UTF-8 BOM is not allowed");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new PatchPlanningError("invalid_utf8", "file must contain valid UTF-8"); }
  if (text.includes("\0")) throw new PatchPlanningError("binary_not_allowed", "NUL bytes are not allowed");
  return text;
}

function encodeCreateContent(content: string, maxFileBytes: number, maxPostimageBytes: number): Buffer {
  assertSurrogateFree(content, "create content contains an unpaired surrogate");
  if (content.startsWith("\uFEFF")) throw new PatchPlanningError("bom_not_allowed", "UTF-8 BOM is not allowed");
  if (content.includes("\0")) throw new PatchPlanningError("binary_not_allowed", "NUL bytes are not allowed");
  const bytes = Buffer.from(content, "utf8");
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new PatchPlanningError("bom_not_allowed", "UTF-8 BOM is not allowed");
  if (bytes.length > maxFileBytes || bytes.length > maxPostimageBytes) throw new PatchPlanningError("postimage_too_large", "create content exceeds the configured byte limit");
  return bytes;
}

function mapParentNotFound(error: unknown, relativePath: string): unknown {
  if (error instanceof WorkspacePathResolutionError && error.code === "not_found") return new PatchPlanningError("parent_not_found", `parent directory does not exist for ${relativePath}`);
  return error;
}

function normalizeHunk(text: string): string {
  if (text.includes("\0")) throw new PatchPlanningError("binary_not_allowed", "patch hunk must not contain NUL");
  assertSurrogateFree(text, "patch hunk contains an unpaired surrogate");
  const normalized = text.replaceAll("\r\n", "\n");
  if (normalized.includes("\r")) throw new PatchPlanningError("mixed_newlines_not_allowed", "patch hunk contains bare CR");
  return normalized;
}

function assertSurrogateFree(text: string, message: string): void {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new PatchPlanningError("invalid_utf8", message);
    } else if (code >= 0xdc00 && code <= 0xdfff) throw new PatchPlanningError("invalid_utf8", message);
  }
}

function revalidatePlan(plan: readonly PlannedChange[], resolver: WorkspacePathResolver, signal: AbortSignal): void {
  for (const planned of plan) revalidateChange(planned, resolver, signal);
}

function revalidateChange(planned: PlannedChange, resolver: WorkspacePathResolver, signal: AbortSignal): void {
  if (planned.op === "update") {
    resolver.revalidateResolvedDirectory(planned.parent, signal);
    resolver.revalidatePatchPreimage(planned.preimage, signal);
  } else if (planned.op === "delete") {
    resolver.revalidateResolvedDirectory(planned.parent, signal);
    resolver.revalidatePatchPreimage(planned.preimage, signal);
  } else if (planned.op === "create") {
    resolver.revalidateResolvedDirectory(planned.parent, signal);
    revalidateAbsent(planned.absent, resolver, signal);
  } else {
    resolver.revalidateResolvedDirectory(planned.sourceParent, signal);
    resolver.revalidatePatchPreimage(planned.preimage, signal);
    resolver.revalidateResolvedDirectory(planned.destinationParent, signal);
    revalidateAbsent(planned.destinationAbsent, resolver, signal);
  }
}

function revalidateAbsent(absent: ResolvedAbsentWorkspacePath, resolver: WorkspacePathResolver, signal: AbortSignal): void {
  const current = resolver.resolveAbsent(absent.inputPath, signal);
  if (current.realPath !== absent.realPath || current.relativePath !== absent.relativePath || current.absolutePath !== absent.absolutePath) {
    throw new WorkspacePathResolutionError("path_changed", "workspace target path changed");
  }
}

function plannedPreconditions(planned: PlannedChange): JsonValue {
  if (planned.op === "update") {
    return asJson({ ...patchPreconditions(planned.preimage), op: "update", postimageSha256: planned.postimageSha256, postimageBytes: planned.postBytes.byteLength, parent: parentPrecondition(planned.parent) });
  }
  if (planned.op === "delete") {
    return asJson({ ...patchPreconditions(planned.preimage), op: "delete", parent: parentPrecondition(planned.parent) });
  }
  if (planned.op === "create") {
    return asJson({ kind: "workspace_patch_create", op: "create", relativePath: planned.absent.relativePath, targetExists: false, postimageSha256: planned.postimageSha256, postimageBytes: planned.postBytes.byteLength, parent: parentPrecondition(planned.parent) });
  }
  return asJson({
    ...patchPreconditions(planned.preimage), op: "move", parent: parentPrecondition(planned.sourceParent),
    destination: { relativePath: planned.destinationAbsent.relativePath, targetExists: false, parent: parentPrecondition(planned.destinationParent) },
  });
}

function parentPrecondition(parent: ResolvedWorkspaceDirectory) {
  return { realPath: parent.realPath, device: parent.device, inode: parent.inode, mode: parent.mode, uid: parent.uid, gid: parent.gid };
}
function patchPreconditions(preimage: PatchPreimage) {
  return { kind: "workspace_patch_preimage", relativePath: preimage.relativePath, realPath: preimage.realPath, sha256: preimage.sha256, sizeBytes: preimage.sizeBytes, device: preimage.device, inode: preimage.inode, mode: preimage.mode, uid: preimage.uid, gid: preimage.gid, newline: preimage.newline };
}

function hookTarget(planned: PlannedChange, index: number): PatchHookTarget {
  const relativePath = planned.op === "create" ? planned.absent.relativePath : planned.preimage.relativePath;
  return {
    relativePath, index, op: planned.op,
    ...(planned.op === "move" ? { destinationPath: planned.destinationAbsent.relativePath } : {}),
  };
}

function directoryTargets(planned: PlannedChange): readonly ResolvedWorkspaceDirectory[] {
  if (planned.op === "move") return [planned.sourceParent, planned.destinationParent];
  return [planned.parent];
}

function uniqueDirectories(directories: readonly ResolvedWorkspaceDirectory[]): readonly ResolvedWorkspaceDirectory[] {
  const seen = new Set<string>();
  return directories.filter((directory) => {
    if (seen.has(directory.absolutePath)) return false;
    seen.add(directory.absolutePath);
    return true;
  });
}

function identityOfPreimage(preimage: PatchPreimage): WorkspaceFileIdentity {
  return { device: preimage.device, inode: preimage.inode, mode: preimage.mode, uid: preimage.uid, gid: preimage.gid };
}

function result(planned: PlannedChange, outcome: PatchFileResult["outcome"], operationId?: string): PatchFileResult {
  const preimageSha256 = planned.op === "create" ? "" : planned.preimage.sha256;
  const postimageSha256 = planned.op === "delete" ? "" : planned.op === "move" ? planned.preimage.sha256 : planned.postimageSha256;
  return {
    op: planned.op,
    relativePath: planned.op === "create" ? planned.absent.relativePath : planned.preimage.relativePath,
    ...(planned.op === "move" ? { destinationPath: planned.destinationAbsent.relativePath } : {}),
    outcome, preimageSha256, postimageSha256,
    ...(operationId ? { operationId } : {}), metadataPreserved: outcome === "failed" || outcome === "not_started" ? [] : preservedMetadata, metadataNotVerified: metadataLoss,
  };
}
function countLineFeeds(text: string): number { let count = 0; for (const character of text) if (character === "\n") count++; return count; }
function errorCode(error: unknown): string { return error instanceof WorkspacePathResolutionError || error instanceof PatchPlanningError ? error.code : "patch_failed"; }
function errorDetails(error: unknown) { return { code: errorCode(error), message: error instanceof Error ? error.message : "Patch failed" }; }
function failed(code: string, output: unknown): ToolExecutionFailedError { return new ToolExecutionFailedError(code, asJson(output)); }
function sha256(bytes: Uint8Array): Sha256 { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
function asJson(value: unknown): JsonValue { return value as JsonValue; }
class PatchPlanningError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "PatchPlanningError"; }
}
