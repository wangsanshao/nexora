import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";

export interface TempRecord {
  operationId: string;
  phase: "reserved" | "temp_synced";
  postimageSha256: string;
  preimageSha256: string;
  targetIdentity: { device: string; inode: string };
  targetOwnership: { group: string; user: string };
  targetPath: string;
  temporaryIdentity?: { device: string; inode: string };
  temporaryPath: string;
  version: 1;
}

export class TempRegistryUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TempRegistryUnsupportedError";
  }
}

export async function reserveTempRecord(
  registryDirectory: string,
  targetPath: string,
  preimageSha256: string,
  postimageSha256: string,
  operationId: string = randomUUID(),
  beforeRecordRename?: (temporaryRecordPath: string) => Promise<void>,
): Promise<TempRecord> {
  await mkdir(registryDirectory, { recursive: true, mode: 0o700 });
  await requireDirectorySync(path.dirname(registryDirectory));
  if (!/^[0-9a-f-]{36}$/i.test(operationId)) {
    throw new Error("Invalid patch operation ID");
  }
  const targetRealPath = await realpath(targetPath);
  const targetMetadata = await lstat(targetRealPath, { bigint: true });
  if (!targetMetadata.isFile() || targetMetadata.nlink !== 1n || targetMetadata.ino === 0n) {
    throw new Error("Patch target must be a private regular file with a stable identity before temp reservation");
  }
  const temporaryPath = path.join(
    path.dirname(targetRealPath),
    `.nexora-patch-${path.basename(targetRealPath)}.${operationId}.tmp`,
  );
  const record: TempRecord = {
    operationId,
    phase: "reserved",
    postimageSha256,
    preimageSha256,
    targetIdentity: {
      device: targetMetadata.dev.toString(),
      inode: targetMetadata.ino.toString(),
    },
    targetOwnership: {
      group: targetMetadata.gid.toString(),
      user: targetMetadata.uid.toString(),
    },
    targetPath: targetRealPath,
    temporaryPath,
    version: 1,
  };
  await writeRecord(registryDirectory, record, beforeRecordRename);
  return record;
}

export async function writeAndSyncRecordedTemp(
  registryDirectory: string,
  record: TempRecord,
  content: Uint8Array,
  mode: number,
  beforeIdentityRecordCommit?: () => Promise<void>,
): Promise<TempRecord> {
  assertRecordPaths(record);
  const temporary = await open(record.temporaryPath, "wx", mode & 0o7777);
  let identity: { device: string; inode: string };
  try {
    try {
      await temporary.writeFile(content);
      if (process.platform !== "win32") {
        await temporary.chmod(mode & 0o7777);
      }
      await temporary.sync();
      const metadata = await temporary.stat({ bigint: true });
      if (metadata.ino === 0n) {
        throw new Error("Patch temp does not expose a stable file identity");
      }
      if (
        process.platform !== "win32" &&
        (metadata.uid.toString() !== record.targetOwnership.user ||
          metadata.gid.toString() !== record.targetOwnership.group)
      ) {
        throw new Error("Patch temp ownership would not preserve target owner/group");
      }
      identity = { device: metadata.dev.toString(), inode: metadata.ino.toString() };
    } finally {
      await temporary.close();
    }
  } catch (error) {
    await rm(record.temporaryPath, { force: true }).catch(() => undefined);
    await requireDirectorySync(path.dirname(record.temporaryPath)).catch(() => undefined);
    throw error;
  }
  try {
    await beforeIdentityRecordCommit?.();
  } catch (error) {
    await rm(record.temporaryPath, { force: true }).catch(() => undefined);
    await requireDirectorySync(path.dirname(record.temporaryPath)).catch(() => undefined);
    throw error;
  }
  const updated: TempRecord = {
    ...record,
    phase: "temp_synced",
    temporaryIdentity: identity,
  };
  await writeRecord(registryDirectory, updated);
  return updated;
}

export async function publishRecordedTemp(record: TempRecord): Promise<void> {
  if (record.phase !== "temp_synced" || !record.temporaryIdentity) {
    throw new Error("Patch temp is not durably recorded as synced");
  }
  assertRecordPaths(record);
  await assertHash(record.targetPath, record.preimageSha256, "target preimage");
  await assertIdentity(record.targetPath, record.targetIdentity);
  await assertOwnership(record.targetPath, record.targetOwnership);
  await assertIdentity(record.temporaryPath, record.temporaryIdentity);
  await assertOwnership(record.temporaryPath, record.targetOwnership);
  await assertHash(record.temporaryPath, record.postimageSha256, "temporary postimage");
  await rename(record.temporaryPath, record.targetPath);
  await requireDirectorySync(path.dirname(record.targetPath));
}

export async function clearTempRecord(
  registryDirectory: string,
  operationId: string,
): Promise<void> {
  await rm(recordPath(registryDirectory, operationId), { force: true });
  await requireDirectorySync(registryDirectory);
}

export async function cleanupRegistryWriteTemps(registryDirectory: string): Promise<number> {
  const { readdir } = await import("node:fs/promises");
  let removed = 0;
  for (const entry of await readdir(registryDirectory, { withFileTypes: true })) {
    if (!/^\.[0-9a-f-]{36}\.json\.[0-9a-f-]{36}\.tmp$/i.test(entry.name)) {
      continue;
    }
    const candidate = path.join(registryDirectory, entry.name);
    const metadata = await lstat(candidate, { bigint: true });
    if (!entry.isFile() || metadata.nlink !== 1n || metadata.ino === 0n) {
      throw new Error("Registry write temp is not a private regular file");
    }
    await rm(candidate, { force: false });
    removed += 1;
  }
  if (removed > 0) {
    await requireDirectorySync(registryDirectory);
  }
  return removed;
}

export async function recoverTempRecord(
  registryDirectory: string,
  operationId: string,
): Promise<
  | "already_recovered"
  | "orphan_removed"
  | "published_confirmed"
  | "reservation_removed"
  | "temp_missing_no_publish"
> {
  const record = await readRecord(registryDirectory, operationId);
  if (!record) {
    return "already_recovered";
  }
  assertRecordPaths(record);
  const targetHash = await fileHash(record.targetPath);
  const targetIdentity = await readIdentity(record.targetPath);
  await assertOwnership(record.targetPath, record.targetOwnership);
  const temporaryMetadata = await lstat(record.temporaryPath, { bigint: true }).catch((error: unknown) => {
    if (readErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  });

  if (temporaryMetadata) {
    const identity = {
      device: temporaryMetadata.dev.toString(),
      inode: temporaryMetadata.ino.toString(),
    };
    if (temporaryMetadata.nlink !== 1n || !temporaryMetadata.isFile() || temporaryMetadata.ino === 0n) {
      throw new Error("Recorded patch temp is not a private regular file with a stable identity");
    }
    if (
      process.platform !== "win32" &&
      (temporaryMetadata.uid.toString() !== record.targetOwnership.user ||
        temporaryMetadata.gid.toString() !== record.targetOwnership.group)
    ) {
      throw new Error("Recorded patch temp ownership changed");
    }
    if (
      record.temporaryIdentity &&
      (identity.device !== record.temporaryIdentity.device ||
        identity.inode !== record.temporaryIdentity.inode)
    ) {
      throw new Error("Recorded patch temp identity changed");
    }
    if ((await fileHash(record.temporaryPath)) !== record.postimageSha256) {
      throw new Error("Recorded patch temp content changed");
    }
    if (
      targetHash !== record.preimageSha256 ||
      targetIdentity.device !== record.targetIdentity.device ||
      targetIdentity.inode !== record.targetIdentity.inode
    ) {
      throw new Error("Target changed while an orphan patch temp remained");
    }
    await rm(record.temporaryPath, { force: false });
    await requireDirectorySync(path.dirname(record.temporaryPath));
    await clearTempRecord(registryDirectory, operationId);
    return "orphan_removed";
  }

  if (targetHash === record.postimageSha256) {
    if (
      !record.temporaryIdentity ||
      targetIdentity.device !== record.temporaryIdentity.device ||
      targetIdentity.inode !== record.temporaryIdentity.inode
    ) {
      throw new Error("Published patch target identity does not match the recorded temp identity");
    }
    await clearTempRecord(registryDirectory, operationId);
    return "published_confirmed";
  }
  if (
    targetHash !== record.preimageSha256 ||
    targetIdentity.device !== record.targetIdentity.device ||
    targetIdentity.inode !== record.targetIdentity.inode
  ) {
    throw new Error("Patch recovery is ambiguous because target matches neither recorded preimage identity nor postimage");
  }
  await clearTempRecord(registryDirectory, operationId);
  return record.phase === "reserved" ? "reservation_removed" : "temp_missing_no_publish";
}

export async function readRecord(
  registryDirectory: string,
  operationId: string,
): Promise<TempRecord | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(operationId)) {
    throw new Error("Invalid patch operation ID");
  }
  let content: string;
  try {
    content = await readFile(recordPath(registryDirectory, operationId), "utf8");
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const parsed = JSON.parse(content) as TempRecord;
  if (parsed.version !== 1 || parsed.operationId !== operationId) {
    throw new Error("Invalid patch temp record");
  }
  return parsed;
}

async function writeRecord(
  registryDirectory: string,
  record: TempRecord,
  beforeRename?: (temporaryRecordPath: string) => Promise<void>,
): Promise<void> {
  const finalPath = recordPath(registryDirectory, record.operationId);
  const temporaryPath = path.join(
    registryDirectory,
    `.${record.operationId}.json.${randomUUID()}.tmp`,
  );
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await beforeRename?.(temporaryPath);
  await rename(temporaryPath, finalPath);
  await requireDirectorySync(registryDirectory);
}

async function requireDirectorySync(directory: string): Promise<void> {
  let handle;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch (error) {
    throw new TempRegistryUnsupportedError(
      `Directory sync is required for patch temp registry: ${readErrorCode(error) ?? "unknown"}`,
    );
  } finally {
    await handle?.close();
  }
}

function assertRecordPaths(record: TempRecord): void {
  if (path.dirname(record.temporaryPath) !== path.dirname(record.targetPath)) {
    throw new Error("Patch temp must be in the target directory");
  }
  const expectedSuffix = `.${record.operationId}.tmp`;
  if (!path.basename(record.temporaryPath).endsWith(expectedSuffix)) {
    throw new Error("Patch temp name does not match its operation record");
  }
}

async function assertIdentity(
  filePath: string,
  expected: { device: string; inode: string },
): Promise<void> {
  const identity = await readIdentity(filePath);
  if (identity.device !== expected.device || identity.inode !== expected.inode) {
    throw new Error("Patch file identity changed before publication");
  }
}

async function readIdentity(filePath: string): Promise<{ device: string; inode: string }> {
  const metadata = await lstat(filePath, { bigint: true });
  if (!metadata.isFile() || metadata.nlink !== 1n || metadata.ino === 0n) {
    throw new Error("Patch file is not a private regular file with a stable identity");
  }
  return {
    device: metadata.dev.toString(),
    inode: metadata.ino.toString(),
  };
}

async function assertOwnership(
  filePath: string,
  expected: { group: string; user: string },
): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  const metadata = await lstat(filePath, { bigint: true });
  if (metadata.uid.toString() !== expected.user || metadata.gid.toString() !== expected.group) {
    throw new Error("Patch file ownership changed");
  }
}

async function assertHash(filePath: string, expected: string, label: string): Promise<void> {
  if ((await fileHash(filePath)) !== expected) {
    throw new Error(`${label} changed`);
  }
}

async function fileHash(filePath: string): Promise<string> {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

function recordPath(registryDirectory: string, operationId: string): string {
  return path.join(registryDirectory, `${operationId}.json`);
}

function readErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof Reflect.get(error, "code") === "string"
    ? (Reflect.get(error, "code") as string)
    : undefined;
}
