import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";

export interface PatchChange {
  expectedSha256: string;
  find: string;
  relativePath: string;
  replace: string;
}

export interface PlannedFile {
  device: string;
  inode: string;
  mode: number;
  ownerGroup: string;
  ownerUser: string;
  newline: "crlf" | "lf" | "none";
  nextBytes: Buffer;
  originalBytes: Buffer;
  preimageSha256: string;
  relativePath: string;
  targetPath: string;
  targetRealPath: string;
}

export interface PatchPlan {
  files: readonly PlannedFile[];
  rootRealPath: string;
}

export interface PatchResult {
  files: readonly {
    metadataNotVerified: readonly ["acl", "timestamps", "windowsSecurityDescriptor", "xattr"];
    metadataPreserved: readonly ["posixModeBits", "posixOwnership"];
    outcome:
      | "committed"
      | "failed"
      | "not_started"
      | "rollback_failed"
      | "rolled_back_with_metadata_limits";
    relativePath: string;
  }[];
  reason?: string;
  status: "committed" | "failed_before_commit" | "partially_applied";
}

export interface CommitOptions {
  beforeCommit?: (index: number, file: PlannedFile) => Promise<void>;
  beforePublish?: (index: number, file: PlannedFile) => Promise<void>;
  beforeRollback?: (index: number, file: PlannedFile) => Promise<void>;
  beforeRollbackPublish?: (index: number, file: PlannedFile) => Promise<void>;
  failBeforeCommitIndex?: number;
}

interface FileIdentity {
  device: string;
  inode: string;
}

class DurableReplaceError extends Error {
  constructor(message: string, readonly publishedIdentity?: FileIdentity) {
    super(message);
    this.name = "DurableReplaceError";
  }
}

const MAX_FILES = 32;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;

export async function planPatch(workspaceRoot: string, changes: readonly PatchChange[]): Promise<PatchPlan> {
  if (changes.length === 0 || changes.length > MAX_FILES) {
    throw new Error(`Patch must contain between 1 and ${MAX_FILES} files`);
  }
  const rootRealPath = await realpath(workspaceRoot);
  const seenRelativePaths = new Set<string>();
  const seenRealPaths = new Set<string>();
  const seenFileIdentities = new Set<string>();
  const files: PlannedFile[] = [];
  let totalPreimageBytes = 0;
  let totalPostimageBytes = 0;

  for (const change of changes) {
    validateRelativePath(change.relativePath);
    const normalized = path.normalize(change.relativePath);
    if (seenRelativePaths.has(normalized)) {
      throw new Error(`Duplicate patch target: ${change.relativePath}`);
    }
    seenRelativePaths.add(normalized);
    await assertNoLinkedPathComponents(rootRealPath, normalized);
    const targetPath = path.join(rootRealPath, normalized);
    const metadata = await lstat(targetPath);
    const bigintMetadata = await lstat(targetPath, { bigint: true });
    if (!metadata.isFile()) {
      throw new Error(`Patch target is not a regular file: ${change.relativePath}`);
    }
    if (metadata.nlink > 1) {
      throw new Error(`Patch target is hard-linked: ${change.relativePath}`);
    }
    const targetRealPath = await realpath(targetPath);
    assertWithinRoot(rootRealPath, targetRealPath);
    const realPathKey = targetRealPath;
    const device = bigintMetadata.dev.toString();
    const inode = bigintMetadata.ino.toString();
    const identityKey = inode === "0" ? undefined : `${device}:${inode}`;
    if (seenRealPaths.has(realPathKey) || (identityKey !== undefined && seenFileIdentities.has(identityKey))) {
      throw new Error(`Patch targets resolve to the same file: ${change.relativePath}`);
    }
    seenRealPaths.add(realPathKey);
    if (identityKey !== undefined) {
      seenFileIdentities.add(identityKey);
    }
    const originalBytes = await readFile(targetPath);
    if (originalBytes.byteLength > MAX_FILE_BYTES) {
      throw new Error(`Patch target exceeds ${MAX_FILE_BYTES} bytes: ${change.relativePath}`);
    }
    totalPreimageBytes += originalBytes.byteLength;
    if (totalPreimageBytes > MAX_TOTAL_BYTES) {
      throw new Error(`Patch preimages exceed ${MAX_TOTAL_BYTES} bytes`);
    }
    const preimageSha256 = sha256(originalBytes);
    if (preimageSha256 !== change.expectedSha256) {
      throw new Error(`Preimage hash mismatch: ${change.relativePath}`);
    }
    const { text, newline } = decodeText(originalBytes, change.relativePath);
    const normalizedText = newline === "crlf" ? text.replaceAll("\r\n", "\n") : text;
    const normalizedFind = normalizeHunkText(change.find, "find");
    const normalizedReplace = normalizeHunkText(change.replace, "replace");
    assertUniqueReplacement(normalizedText, normalizedFind);
    const normalizedPostimageBytes =
      Buffer.byteLength(normalizedText, "utf8") -
      Buffer.byteLength(normalizedFind, "utf8") +
      Buffer.byteLength(normalizedReplace, "utf8");
    const postimageLineFeeds =
      countLineFeeds(normalizedText) - countLineFeeds(normalizedFind) + countLineFeeds(normalizedReplace);
    const predictedPostimageBytes =
      normalizedPostimageBytes + (newline === "crlf" ? postimageLineFeeds : 0);
    if (predictedPostimageBytes > MAX_FILE_BYTES) {
      throw new Error(`Patch postimage exceeds ${MAX_FILE_BYTES} bytes: ${change.relativePath}`);
    }
    totalPostimageBytes += predictedPostimageBytes;
    if (totalPostimageBytes > MAX_TOTAL_BYTES) {
      throw new Error(`Patch postimages exceed ${MAX_TOTAL_BYTES} bytes`);
    }
    const nextNormalized = applySingleReplacement(normalizedText, normalizedFind, normalizedReplace);
    const nextText = newline === "crlf" ? nextNormalized.replaceAll("\n", "\r\n") : nextNormalized;
    const nextBytes = Buffer.from(nextText, "utf8");
    if (nextBytes.byteLength !== predictedPostimageBytes) {
      throw new Error(`Patch postimage size prediction failed: ${change.relativePath}`);
    }
    files.push({
      device,
      inode,
      mode: metadata.mode,
      ownerGroup: bigintMetadata.gid.toString(),
      ownerUser: bigintMetadata.uid.toString(),
      newline,
      nextBytes,
      originalBytes,
      preimageSha256,
      relativePath: normalized,
      targetPath,
      targetRealPath,
    });
  }

  return { files, rootRealPath };
}

export async function commitPatch(
  plan: PatchPlan,
  options: CommitOptions = {},
): Promise<PatchResult> {
  await revalidatePlan(plan);
  const parentDirectories = [...new Set(plan.files.map((file) => path.dirname(file.targetPath)))];
  for (const parentDirectory of parentDirectories) {
    if (!(await syncDirectory(parentDirectory))) {
      return failedBeforeCommit(plan, "directory_sync_unsupported");
    }
  }

  const outcomes = plan.files.map((file) => fileOutcome(file.relativePath, "not_started"));
  const committedIndexes: number[] = [];
  const committedIdentities = new Map<number, FileIdentity>();
  let attemptedIndex: number | undefined;

  try {
    for (const [index, file] of plan.files.entries()) {
      attemptedIndex = index;
      if (options.failBeforeCommitIndex === index) {
        throw new Error(`Injected failure before commit index ${index}`);
      }
      await options.beforeCommit?.(index, file);
      await revalidateFile(plan.rootRealPath, file, file.preimageSha256, {
        device: file.device,
        inode: file.inode,
      });
      const committedIdentity = await durableReplace(
        file.targetPath,
        file.nextBytes,
        file.mode,
        { group: file.ownerGroup, user: file.ownerUser },
        async () => {
          await options.beforePublish?.(index, file);
          await revalidateFile(plan.rootRealPath, file, file.preimageSha256, {
            device: file.device,
            inode: file.inode,
          });
        },
      );
      outcomes[index] = fileOutcome(file.relativePath, "committed");
      committedIndexes.push(index);
      committedIdentities.set(index, committedIdentity);
    }
    return { files: outcomes, status: "committed" };
  } catch (error) {
    if (
      error instanceof DurableReplaceError &&
      error.publishedIdentity !== undefined &&
      attemptedIndex !== undefined &&
      !committedIndexes.includes(attemptedIndex)
    ) {
      committedIndexes.push(attemptedIndex);
      const attempted = plan.files[attemptedIndex];
      if (attempted) {
        outcomes[attemptedIndex] = fileOutcome(attempted.relativePath, "committed");
        committedIdentities.set(attemptedIndex, error.publishedIdentity);
      }
    }
    if (committedIndexes.length === 0) {
      return {
        files: outcomes.map((outcome, index) =>
          index === attemptedIndex ? { ...outcome, outcome: "failed" as const } : outcome,
        ),
        reason: error instanceof Error ? error.message : String(error),
        status: "failed_before_commit",
      };
    }

    for (const index of committedIndexes.reverse()) {
      const file = plan.files[index];
      if (!file) {
        continue;
      }
      try {
        const committedIdentity = committedIdentities.get(index);
        if (!committedIdentity) {
          throw new Error("Committed file identity is unavailable");
        }
        await options.beforeRollback?.(index, file);
        await revalidateFile(plan.rootRealPath, file, sha256(file.nextBytes), committedIdentity);
        await durableReplace(
          file.targetPath,
          file.originalBytes,
          file.mode,
          { group: file.ownerGroup, user: file.ownerUser },
          async () => {
            await options.beforeRollbackPublish?.(index, file);
            await revalidateFile(plan.rootRealPath, file, sha256(file.nextBytes), committedIdentity);
          },
        );
        outcomes[index] = fileOutcome(file.relativePath, "rolled_back_with_metadata_limits");
      } catch {
        outcomes[index] = fileOutcome(file.relativePath, "rollback_failed");
      }
    }
    const failedIndex =
      error instanceof DurableReplaceError && error.publishedIdentity !== undefined
        ? undefined
        : attemptedIndex;
    if (failedIndex !== undefined && outcomes[failedIndex]) {
      outcomes[failedIndex] = fileOutcome(outcomes[failedIndex].relativePath, "failed");
    }
    return {
      files: outcomes,
      reason: error instanceof Error ? error.message : String(error),
      status: "partially_applied",
    };
  }
}

export function applySingleReplacement(text: string, find: string, replace: string): string {
  const first = assertUniqueReplacement(text, find);
  return `${text.slice(0, first)}${replace}${text.slice(first + find.length)}`;
}

function assertUniqueReplacement(text: string, find: string): number {
  if (find.length === 0) {
    throw new Error("Replacement search text must not be empty");
  }
  const first = text.indexOf(find);
  if (first === -1) {
    throw new Error("Replacement search text was not found");
  }
  if (text.indexOf(find, first + find.length) !== -1) {
    throw new Error("Replacement search text is ambiguous");
  }
  return first;
}

function countLineFeeds(text: string): number {
  let count = 0;
  for (const character of text) {
    if (character === "\n") {
      count += 1;
    }
  }
  return count;
}

export function sha256(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export async function createSyncedPatchTempForCrashTest(
  targetPath: string,
  content: Uint8Array,
  mode: number,
): Promise<string> {
  const temporaryPath = patchTemporaryPath(targetPath);
  const temporary = await open(temporaryPath, "wx", mode & 0o7777);
  try {
    await temporary.writeFile(content);
    if (process.platform !== "win32") {
      await temporary.chmod(mode & 0o7777);
    }
    await temporary.sync();
  } finally {
    await temporary.close();
  }
  return temporaryPath;
}

async function revalidatePlan(plan: PatchPlan): Promise<void> {
  for (const file of plan.files) {
    await revalidateFile(plan.rootRealPath, file, file.preimageSha256, {
      device: file.device,
      inode: file.inode,
    });
  }
}

async function revalidateFile(
  rootRealPath: string,
  file: PlannedFile,
  expectedSha256: string,
  expectedIdentity: FileIdentity,
): Promise<void> {
  await assertNoLinkedPathComponents(rootRealPath, file.relativePath);
  const metadata = await lstat(file.targetPath);
  const bigintMetadata = await lstat(file.targetPath, { bigint: true });
  const identityChanged =
    expectedIdentity.inode !== "0" &&
    (bigintMetadata.dev.toString() !== expectedIdentity.device ||
      bigintMetadata.ino.toString() !== expectedIdentity.inode);
  const ownershipChanged =
    process.platform !== "win32" &&
    (bigintMetadata.uid.toString() !== file.ownerUser ||
      bigintMetadata.gid.toString() !== file.ownerGroup);
  if (
    !metadata.isFile() ||
    metadata.nlink > 1 ||
    metadata.mode !== file.mode ||
    identityChanged ||
    ownershipChanged
  ) {
    throw new Error(`Patch target metadata changed: ${file.relativePath}`);
  }
  const currentRealPath = await realpath(file.targetPath);
  if (currentRealPath !== file.targetRealPath) {
    throw new Error(`Patch target realpath changed: ${file.relativePath}`);
  }
  const currentBytes = await readFile(file.targetPath);
  if (sha256(currentBytes) !== expectedSha256) {
    throw new Error(`Patch target preimage changed: ${file.relativePath}`);
  }
}

async function durableReplace(
  targetPath: string,
  content: Uint8Array,
  mode: number,
  expectedOwnership: { group: string; user: string },
  beforePublish: () => Promise<void>,
): Promise<FileIdentity> {
  const parentDirectory = path.dirname(targetPath);
  const temporaryPath = patchTemporaryPath(targetPath);
  const temporary = await open(temporaryPath, "wx", mode & 0o7777);
  let renamed = false;
  let publishedIdentity: FileIdentity | undefined;
  try {
    await temporary.writeFile(content);
    if (process.platform !== "win32") {
      await temporary.chmod(mode & 0o7777);
    }
    await temporary.sync();
    const temporaryMetadata = await temporary.stat({ bigint: true });
    publishedIdentity = {
      device: temporaryMetadata.dev.toString(),
      inode: temporaryMetadata.ino.toString(),
    };
    if (
      process.platform !== "win32" &&
      (temporaryMetadata.uid.toString() !== expectedOwnership.user ||
        temporaryMetadata.gid.toString() !== expectedOwnership.group)
    ) {
      throw new Error("Patch temp ownership would not preserve the target owner/group");
    }
    await temporary.close();
    await beforePublish();
    await rename(temporaryPath, targetPath);
    renamed = true;
    if (!(await syncDirectory(parentDirectory))) {
      throw new Error(`Directory sync unsupported after rename: ${parentDirectory}`);
    }
    if (!publishedIdentity) {
      throw new Error("Published file identity is unavailable");
    }
    return publishedIdentity;
  } catch (error) {
    throw new DurableReplaceError(
      error instanceof Error ? error.message : String(error),
      renamed ? publishedIdentity : undefined,
    );
  } finally {
    await temporary.close().catch(() => undefined);
    if (!renamed) {
      await rm(temporaryPath, { force: true });
    }
  }
}

async function syncDirectory(directory: string): Promise<boolean> {
  if (process.env.NEXORA_PATCH_FORCE_DIRECTORY_SYNC_UNSUPPORTED === "1") {
    return false;
  }
  let handle;
  try {
    handle = await open(directory, "r");
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

async function assertNoLinkedPathComponents(rootRealPath: string, relativePath: string): Promise<void> {
  const parts = relativePath.split(path.sep).filter(Boolean);
  let current = rootRealPath;
  for (const part of parts) {
    current = path.join(current, part);
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) {
      throw new Error(`Patch path contains a symbolic link: ${relativePath}`);
    }
  }
}

function validateRelativePath(relativePath: string): void {
  if (relativePath.length === 0 || path.isAbsolute(relativePath)) {
    throw new Error(`Patch path must be relative: ${relativePath}`);
  }
  const normalized = path.normalize(relativePath);
  if (normalized === ".." || normalized.startsWith(`..${path.sep}`)) {
    throw new Error(`Patch path escapes workspace: ${relativePath}`);
  }
}

function assertWithinRoot(rootRealPath: string, targetRealPath: string): void {
  const relative = path.relative(rootRealPath, targetRealPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Patch target escapes workspace: ${targetRealPath}`);
  }
}

function decodeText(bytes: Buffer, relativePath: string): {
  newline: PlannedFile["newline"];
  text: string;
} {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    throw new Error(`UTF-8 BOM is not supported by this spike: ${relativePath}`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`Patch target is not valid UTF-8: ${relativePath}`);
  }
  if (text.includes("\0")) {
    throw new Error(`Patch target appears to be binary: ${relativePath}`);
  }
  const crlfCount = text.match(/\r\n/g)?.length ?? 0;
  const bareLfCount = text.replaceAll("\r\n", "").match(/\n/g)?.length ?? 0;
  const bareCrCount = text.replaceAll("\r\n", "").match(/\r/g)?.length ?? 0;
  if (bareCrCount > 0 || (crlfCount > 0 && bareLfCount > 0)) {
    throw new Error(`Mixed or unsupported newline style: ${relativePath}`);
  }
  return {
    newline: crlfCount > 0 ? "crlf" : bareLfCount > 0 ? "lf" : "none",
    text,
  };
}

function patchTemporaryPath(targetPath: string): string {
  return path.join(
    path.dirname(targetPath),
    `.nexora-patch-${path.basename(targetPath)}.${randomUUID()}.tmp`,
  );
}

function normalizeHunkText(text: string, field: "find" | "replace"): string {
  const withoutCrlf = text.replaceAll("\r\n", "\n");
  if (withoutCrlf.includes("\r")) {
    throw new Error(`Patch ${field} contains a bare carriage return`);
  }
  return withoutCrlf;
}

function fileOutcome(
  relativePath: string,
  outcome: PatchResult["files"][number]["outcome"],
): PatchResult["files"][number] {
  return {
    metadataNotVerified: ["acl", "timestamps", "windowsSecurityDescriptor", "xattr"] as const,
    metadataPreserved: ["posixModeBits", "posixOwnership"] as const,
    outcome,
    relativePath,
  };
}

function failedBeforeCommit(plan: PatchPlan, reason: string): PatchResult {
  return {
    files: plan.files.map((file) => fileOutcome(file.relativePath, "not_started")),
    reason,
    status: "failed_before_commit",
  };
}
