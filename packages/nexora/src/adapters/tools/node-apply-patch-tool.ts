import { createHash, randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import path from "node:path";

import type { JsonObject, JsonValue, JsonValueLimits } from "../../domain/json-value.js";
import { type ToolDefinition, type ToolExecutionContext, type ToolIntentBinding } from "../../application/tools/tool-registry.js";
import { ToolExecutionFailedError, ToolExecutionUncertainError } from "../../application/tools/tool-execution-envelope.js";
import { NodePatchTempRegistry, syncPatchDirectory, type PatchRegistryHooks, type PatchTempRecord } from "./node-patch-temp-registry.js";
import { WorkspacePathResolutionError, WorkspacePathResolver, type PatchPreimage, type ResolvedWorkspaceDirectory, type WorkspaceFileIdentity } from "./workspace-path-resolver.js";

export interface NodeApplyPatchToolOptions {
  readonly workspaceRoot: string;
  readonly cwd?: string;
  readonly maxFileBytes?: number;
  readonly maxPostimageBytes?: number;
  readonly timeoutMs?: number;
  readonly outputLimits?: JsonValueLimits;
  readonly hooks?: NodeApplyPatchToolHooks;
}

export interface NodeApplyPatchToolHooks extends PatchRegistryHooks {
  beforeCommit?(planned: { readonly relativePath: string; readonly index: number }): void;
  beforePublish?(planned: { readonly relativePath: string; readonly index: number }): void;
  afterCommit?(planned: { readonly relativePath: string; readonly index: number }): void;
  beforeRollbackPublish?(planned: { readonly relativePath: string; readonly index: number }): void;
  beforeDirectorySync?(value: { readonly directory: string; readonly phase: "preflight" | "published" | "rollback" }): void;
}

interface PatchChange {
  readonly relativePath: string;
  readonly expectedSha256: `sha256:${string}`;
  readonly find: string;
  readonly replace: string;
}
interface ApplyPatchInput { readonly changes: readonly PatchChange[] }
interface PlannedPatchFile {
  readonly change: PatchChange;
  readonly preimage: PatchPreimage;
  readonly parent: ResolvedWorkspaceDirectory;
  readonly originalBytes: Uint8Array;
  readonly postBytes: Uint8Array;
  readonly postimageSha256: `sha256:${string}`;
}
interface CommittedPatchFile extends PlannedPatchFile {
  readonly publishedIdentity: WorkspaceFileIdentity;
  readonly record: PatchTempRecord;
}
interface PatchFileResult {
  readonly relativePath: string;
  readonly outcome: "committed" | "failed" | "not_started" | "rolled_back_with_metadata_limits" | "rollback_failed";
  readonly preimageSha256: string;
  readonly postimageSha256: string;
  readonly operationId?: string;
  readonly metadataPreserved: readonly string[];
  readonly metadataNotVerified: readonly string[];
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
    const plan = planPatch(parsePatchInput(input), resolver, maxPostimageBytes, signal);
    let consumed = false;
    return {
      preconditions: {
        kind: "workspace_patch_preimages", metadataLoss: [...metadataLoss],
        files: plan.map((file) => ({ ...patchPreconditions(file.preimage), postimageSha256: file.postimageSha256, postimageBytes: file.postBytes.byteLength,
          parent: { realPath: file.parent.realPath, device: file.parent.device, inode: file.parent.inode, mode: file.parent.mode, uid: file.parent.uid, gid: file.parent.gid } })),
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
    name: "apply_patch", description: "Apply replacement patches to existing workspace files", revision: "node-apply-patch:v2",
    input: { schema: patchSchema, parse: parsePatchInput }, concurrency: "exclusive", sideEffect: "write",
    // Every change carries an expected preimage hash, so re-running a committed
    // patch fails validation instead of applying twice.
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

async function executePlan(plan: readonly PlannedPatchFile[], resolver: WorkspacePathResolver, rollbackResolver: WorkspacePathResolver, registry: NodePatchTempRegistry, hooks: NodeApplyPatchToolHooks | undefined, { signal }: ToolExecutionContext): Promise<JsonValue> {
  const committed: CommittedPatchFile[] = [];
  let attempted: PlannedPatchFile | undefined;
  let activeRecord: PatchTempRecord | undefined;
  let pendingOperationId: string | undefined;
  let uncertain = false;
  try {
    revalidatePlan(plan, resolver, signal);
    // Every parent must support directory sync before the first target rename.
    for (const directory of new Set(plan.map((file) => file.parent.absolutePath))) {
      signal.throwIfAborted();
      hooks?.beforeDirectorySync?.({ directory, phase: "preflight" });
      syncPatchDirectory(directory);
    }
    for (const [index, file] of plan.entries()) {
      attempted = file;
      activeRecord = undefined;
      pendingOperationId = undefined;
      signal.throwIfAborted();
      hooks?.beforeCommit?.({ relativePath: file.preimage.relativePath, index });
      resolver.revalidateResolvedDirectory(file.parent, signal);
      resolver.revalidatePatchPreimage(file.preimage, signal);
      pendingOperationId = randomUUID();
      activeRecord = registry.reserve(file.preimage, file.postimageSha256, pendingOperationId);
      activeRecord = registry.writeTemp(activeRecord, file.postBytes);
      hooks?.beforePublish?.({ relativePath: file.preimage.relativePath, index });
      resolver.revalidateResolvedDirectory(file.parent, signal);
      resolver.revalidatePatchPreimage(file.preimage, signal);
      const publishedIdentity = registry.assertPublishable(activeRecord);
      signal.throwIfAborted();
      try { renameSync(activeRecord.temporaryPath, file.preimage.absolutePath); } catch (error) {
        uncertain = true;
        throw error;
      }
      // Capture the actual published inode immediately, before any fallible sync/hook.
      committed.push({ ...file, publishedIdentity, record: activeRecord });
      uncertain = true;
      registry.afterPublish(activeRecord);
      hooks?.beforeDirectorySync?.({ directory: file.parent.absolutePath, phase: "published" });
      syncPatchDirectory(file.parent.absolutePath);
      registry.clear(activeRecord);
      uncertain = false;
      activeRecord = undefined;
      pendingOperationId = undefined;
      hooks?.afterCommit?.({ relativePath: file.preimage.relativePath, index });
    }
    return asJson({ status: "committed", files: committed.map((file) => result(file, "committed", file.record.operationId)) });
  } catch (error) {
    const cleanup: string[] = [];
    if (pendingOperationId && !committed.some((file) => file.record.operationId === pendingOperationId)) {
      try { registry.recover(pendingOperationId); } catch { cleanup.push(pendingOperationId); }
    }
    const rollbacks = new Map<string, PatchFileResult>();
    // Cancellation stops new commits, not the safety cleanup of already-published inodes.
    for (const [index, file] of [...committed].reverse().entries()) {
      let rollbackRecord: PatchTempRecord | undefined;
      let rollbackOperationId: string | undefined;
      try {
        const current = rollbackResolver.snapshotPatchPreimage(file.change.relativePath);
        assertPublished(current, file);
        rollbackOperationId = randomUUID();
        rollbackRecord = registry.reserve(current, file.preimage.sha256, rollbackOperationId);
        rollbackRecord = registry.writeTemp(rollbackRecord, file.originalBytes);
        hooks?.beforeRollbackPublish?.({ relativePath: file.preimage.relativePath, index });
        resolver.revalidateResolvedDirectory(file.parent);
        assertPublished(rollbackResolver.snapshotPatchPreimage(file.change.relativePath), file);
        const restoredIdentity = registry.assertPublishable(rollbackRecord);
        try { renameSync(rollbackRecord.temporaryPath, file.preimage.absolutePath); } catch (error) { uncertain = true; throw error; }
        try {
          hooks?.beforeDirectorySync?.({ directory: file.parent.absolutePath, phase: "rollback" });
          syncPatchDirectory(file.parent.absolutePath);
          registry.clear(rollbackRecord);
          registry.clearAfterRollback(file.record, restoredIdentity);
        } catch (error) { uncertain = true; throw error; }
        rollbacks.set(file.preimage.relativePath, result(file, "rolled_back_with_metadata_limits", file.record.operationId));
      } catch {
        if (rollbackOperationId) {
          try { registry.recover(rollbackOperationId); } catch { cleanup.push(rollbackOperationId); }
        }
        try { if (registry.read(file.record.operationId)) cleanup.push(file.record.operationId); } catch { cleanup.push(file.record.operationId); }
        rollbacks.set(file.preimage.relativePath, result(file, "rollback_failed", file.record.operationId));
      }
    }
    const output = asJson({
      status: committed.length > 0 ? "partially_applied" : uncertain ? "uncertain" : "failed_before_commit",
      files: plan.map((file) => rollbacks.get(file.preimage.relativePath) ?? result(file, file === attempted ? "failed" : "not_started", file === attempted ? pendingOperationId : undefined)),
      error: errorDetails(error), ...(cleanup.length > 0 ? { recoveryRequired: cleanup } : {}),
    });
    if (uncertain) throw new ToolExecutionUncertainError("patch_durability_uncertain", output);
    throw failed(committed.length > 0 ? "patch_partially_applied" : errorCode(error), output);
  }
}

function assertPublished(current: PatchPreimage, file: CommittedPatchFile): void {
  const expected = file.publishedIdentity;
  if (current.realPath !== file.preimage.realPath || current.sha256 !== file.postimageSha256 || current.device !== expected.device || current.inode !== expected.inode || current.mode !== expected.mode || current.uid !== expected.uid || current.gid !== expected.gid) {
    throw new Error("Rollback refused because the published inode, content or metadata changed");
  }
}

const patchSchema = Object.freeze({
  type: "object", properties: { changes: { type: "array", minItems: 1, maxItems: maxPatchChanges, items: {
    type: "object", properties: { relativePath: { type: "string", minLength: 1 }, expectedSha256: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" }, find: { type: "string", minLength: 1 }, replace: { type: "string" } },
    required: ["relativePath", "expectedSha256", "find", "replace"], additionalProperties: false,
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
  if (Object.keys(value).some((key) => !["relativePath", "expectedSha256", "find", "replace"].includes(key))) throw new TypeError("unknown apply_patch change field");
  if (typeof value.relativePath !== "string" || value.relativePath.length === 0) throw new TypeError("relativePath must be a non-empty string");
  if (typeof value.expectedSha256 !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.expectedSha256)) throw new TypeError("expectedSha256 must be a sha256 digest");
  if (typeof value.find !== "string" || value.find.length === 0) throw new TypeError("find must be a non-empty string");
  if (typeof value.replace !== "string") throw new TypeError("replace must be a string");
  return { relativePath: value.relativePath, expectedSha256: value.expectedSha256 as `sha256:${string}`, find: value.find, replace: value.replace };
}

function planPatch(input: ApplyPatchInput, resolver: WorkspacePathResolver, maxPostimageBytes: number, signal: AbortSignal): readonly PlannedPatchFile[] {
  const seen = new Set<string>();
  return input.changes.map((change) => {
    const preimage = resolver.snapshotPatchPreimage(change.relativePath, signal);
    const key = `${preimage.device}:${preimage.inode}`;
    if (seen.has(key)) throw new PatchPlanningError("duplicate_target", "apply_patch targets the same inode more than once");
    seen.add(key);
    if (preimage.sha256 !== change.expectedSha256) throw new PatchPlanningError("preimage_mismatch", `preimage mismatch for ${change.relativePath}`);
    const bytes = preimage.bytes;
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new PatchPlanningError("bom_not_allowed", "UTF-8 BOM is not allowed");
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new PatchPlanningError("invalid_utf8", "file must contain valid UTF-8"); }
    if (text.includes("\0")) throw new PatchPlanningError("binary_not_allowed", "NUL bytes are not allowed");
    // A CRLF hunk can consume at most twice the bounded UTF-8 pre/postimage bytes.
    if (Buffer.byteLength(change.find) > bytes.length * 2 || Buffer.byteLength(change.replace) > maxPostimageBytes * 2) throw new PatchPlanningError("postimage_too_large", "hunk exceeds the configured byte limit");
    const find = normalizeHunk(change.find);
    const replace = normalizeHunk(change.replace);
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
    const parent = resolver.snapshotResolvedDirectory(path.dirname(change.relativePath), signal);
    return { change, preimage, parent, originalBytes: bytes, postBytes, postimageSha256: sha256(postBytes) };
  });
}

function normalizeHunk(text: string): string {
  if (text.includes("\0")) throw new PatchPlanningError("binary_not_allowed", "patch hunk must not contain NUL");
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new PatchPlanningError("invalid_utf8", "patch hunk contains an unpaired surrogate");
    } else if (code >= 0xdc00 && code <= 0xdfff) throw new PatchPlanningError("invalid_utf8", "patch hunk contains an unpaired surrogate");
  }
  const normalized = text.replaceAll("\r\n", "\n");
  if (normalized.includes("\r")) throw new PatchPlanningError("mixed_newlines_not_allowed", "patch hunk contains bare CR");
  return normalized;
}

function revalidatePlan(plan: readonly PlannedPatchFile[], resolver: WorkspacePathResolver, signal: AbortSignal): void {
  for (const file of plan) {
    resolver.revalidateResolvedDirectory(file.parent, signal);
    resolver.revalidatePatchPreimage(file.preimage, signal);
  }
}

function patchPreconditions(preimage: PatchPreimage) {
  return { kind: "workspace_patch_preimage", relativePath: preimage.relativePath, realPath: preimage.realPath, sha256: preimage.sha256, sizeBytes: preimage.sizeBytes, device: preimage.device, inode: preimage.inode, mode: preimage.mode, uid: preimage.uid, gid: preimage.gid, newline: preimage.newline };
}
function result(file: PlannedPatchFile, outcome: PatchFileResult["outcome"], operationId?: string): PatchFileResult {
  return { relativePath: file.preimage.relativePath, outcome, preimageSha256: file.preimage.sha256, postimageSha256: file.postimageSha256,
    ...(operationId ? { operationId } : {}), metadataPreserved: outcome === "failed" || outcome === "not_started" ? [] : preservedMetadata, metadataNotVerified: metadataLoss };
}
function countLineFeeds(text: string): number { let count = 0; for (const character of text) if (character === "\n") count++; return count; }
function errorCode(error: unknown): string { return error instanceof WorkspacePathResolutionError || error instanceof PatchPlanningError ? error.code : "patch_failed"; }
function errorDetails(error: unknown) { return { code: errorCode(error), message: error instanceof Error ? error.message : "Patch failed" }; }
function failed(code: string, output: unknown): ToolExecutionFailedError { return new ToolExecutionFailedError(code, asJson(output)); }
function sha256(bytes: Uint8Array): `sha256:${string}` { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
function asJson(value: unknown): JsonValue { return value as JsonValue; }
class PatchPlanningError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "PatchPlanningError"; }
}
