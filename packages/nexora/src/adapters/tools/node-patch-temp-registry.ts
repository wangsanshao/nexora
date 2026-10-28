import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, realpathSync, renameSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { readBoundedWorkspaceFile, WorkspacePathResolver, type PatchPreimage, type WorkspaceFileIdentity } from "./workspace-path-resolver.js";

export interface PatchTempRecord {
  readonly version: 1;
  readonly operationId: string;
  readonly phase: "reserved" | "temp_synced";
  readonly targetPath: string;
  readonly temporaryPath: string;
  readonly relativePath: string;
  readonly targetIdentity: WorkspaceFileIdentity;
  readonly preimageSha256: string;
  readonly postimageSha256: string;
  readonly temporaryIdentity?: WorkspaceFileIdentity;
}

export interface PatchRegistryHooks {
  beforeRecordRename?(record: PatchTempRecord, recordTempPath: string): void;
  afterReservation?(record: PatchTempRecord): void;
  beforeIdentityRecord?(record: PatchTempRecord): void;
  afterIdentityRecord?(record: PatchTempRecord): void;
  afterPublish?(record: PatchTempRecord): void;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const recordCap = 16 * 1024;
const maxRegistryEntries = 256;

// Recovery is caller-directed by exact operation ID; it never replays a patch.
export class NodePatchTempRegistry {
  readonly #root: string;
  readonly #directory: string;
  readonly #maxBytes: number;
  readonly #resolver: WorkspacePathResolver;
  readonly #hooks: PatchRegistryHooks;
  #directoryIdentity: WorkspaceFileIdentity | undefined;

  constructor(workspaceRoot: string, maxBytes: number, hooks: PatchRegistryHooks = {}) {
    this.#root = realpathSync.native(path.resolve(workspaceRoot));
    this.#directory = path.join(this.#root, ".nexora-patch-registry");
    this.#maxBytes = maxBytes;
    this.#resolver = new WorkspacePathResolver({ workspaceRoot: this.#root, maxFileBytes: maxBytes });
    this.#hooks = hooks;
  }

  reserve(preimage: PatchPreimage, postimageSha256: string, operationId: string = randomUUID()): PatchTempRecord {
    assertOperationId(operationId);
    this.#resolver.revalidatePatchPreimage({ ...preimage, inputPath: preimage.relativePath });
    this.#ensureDirectory();
    this.#assertCapacity(1);
    if (tryLstat(this.#recordPath(operationId))) throw new Error("Patch operation already has a temp record");
    const targetPath = preimage.realPath;
    const record: PatchTempRecord = {
      version: 1, operationId, phase: "reserved", targetPath,
      temporaryPath: path.join(path.dirname(targetPath), `.nexora-patch-${path.basename(targetPath)}.${operationId}.tmp`),
      relativePath: preimage.relativePath, targetIdentity: fileIdentity(preimage),
      preimageSha256: preimage.sha256, postimageSha256,
    };
    this.#writeRecord(record);
    this.#hooks.afterReservation?.(record);
    return record;
  }

  writeTemp(record: PatchTempRecord, bytes: Uint8Array): PatchTempRecord {
    this.#validateRecord(record);
    if (bytes.byteLength > this.#maxBytes || hash(bytes) !== record.postimageSha256) throw new Error("Patch temp exceeds cap or differs from planned postimage");
    this.#assertRecorded(record);
    const fd = openSync(record.temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    let temporaryIdentity: WorkspaceFileIdentity;
    try {
      writeAll(fd, bytes);
      const uid = Number(record.targetIdentity.uid);
      const gid = Number(record.targetIdentity.gid);
      if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || process.platform === "win32") throw new Error("Exact POSIX metadata preservation is unavailable");
      const created = fstatSync(fd, { bigint: true });
      if (created.uid.toString() !== record.targetIdentity.uid || created.gid.toString() !== record.targetIdentity.gid) fchownSync(fd, uid, gid);
      // chown may clear setuid/setgid bits, so mode is applied and verified last.
      fchmodSync(fd, record.targetIdentity.mode);
      const metadata = fstatSync(fd, { bigint: true });
      assertRegular(metadata);
      temporaryIdentity = fileIdentity(metadata);
      assertMetadata(temporaryIdentity, record.targetIdentity);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    syncPatchDirectory(path.dirname(record.temporaryPath));
    this.#hooks.beforeIdentityRecord?.(record);
    const updated: PatchTempRecord = { ...record, phase: "temp_synced", temporaryIdentity };
    this.#writeRecord(updated);
    this.#hooks.afterIdentityRecord?.(updated);
    return updated;
  }

  assertPublishable(record: PatchTempRecord): WorkspaceFileIdentity {
    this.#validateRecord(record);
    this.#assertRecorded(record);
    if (record.phase !== "temp_synced" || !record.temporaryIdentity) throw new Error("Patch temp has not been durably recorded");
    this.#assertFile(record.targetPath, record.targetIdentity, record.preimageSha256);
    this.#assertFile(record.temporaryPath, record.temporaryIdentity, record.postimageSha256);
    return record.temporaryIdentity;
  }

  afterPublish(record: PatchTempRecord): void { this.#hooks.afterPublish?.(record); }

  clear(record: PatchTempRecord): void {
    this.#assertRecorded(record);
    const expected = record.temporaryIdentity ?? record.targetIdentity;
    const expectedHash = record.temporaryIdentity ? record.postimageSha256 : record.preimageSha256;
    this.#assertFile(record.targetPath, expected, expectedHash);
    unlinkSync(this.#recordPath(record.operationId));
    syncPatchDirectory(this.#directory);
  }

  clearAfterRollback(record: PatchTempRecord, restoredIdentity: WorkspaceFileIdentity): void {
    this.#assertFile(record.targetPath, restoredIdentity, record.preimageSha256);
    if (this.read(record.operationId)) this.#removeRecord(record);
  }

  recover(operationId: string): "already_recovered" | "orphan_removed" | "published_confirmed" | "reservation_removed" | "temp_missing_no_publish" {
    assertOperationId(operationId);
    if (!tryLstat(this.#directory)) return "already_recovered";
    this.#ensureDirectory();
    this.#cleanupRecordWriteTemps(operationId);
    const record = this.read(operationId);
    if (!record) return "already_recovered";
    const target = this.#snapshot(record.targetPath);
    assertMetadata(target.identity, record.targetIdentity);
    const temporary = tryLstat(record.temporaryPath);
    if (temporary) {
      assertRegular(temporary);
      const temp = this.#snapshot(record.temporaryPath);
      assertMetadata(temp.identity, record.targetIdentity);
      if (record.temporaryIdentity) assertIdentity(temp.identity, record.temporaryIdentity);
      if (temp.sha256 !== record.postimageSha256) throw new Error("Recorded patch temp content changed");
      assertIdentity(target.identity, record.targetIdentity);
      if (target.sha256 !== record.preimageSha256) throw new Error("Target changed while orphan patch temp remained");
      this.#assertFile(record.temporaryPath, temp.identity, record.postimageSha256);
      unlinkSync(record.temporaryPath);
      syncPatchDirectory(path.dirname(record.temporaryPath));
      this.#removeRecord(record);
      return "orphan_removed";
    }
    if (record.temporaryIdentity && target.sha256 === record.postimageSha256) {
      assertIdentity(target.identity, record.temporaryIdentity);
      // Re-establish directory durability before confirming a post-rename crash.
      syncPatchDirectory(path.dirname(record.targetPath));
      this.#removeRecord(record);
      return "published_confirmed";
    }
    assertIdentity(target.identity, record.targetIdentity);
    if (target.sha256 !== record.preimageSha256) throw new Error("Patch recovery matches neither recorded preimage nor published identity");
    this.#removeRecord(record);
    return record.phase === "reserved" ? "reservation_removed" : "temp_missing_no_publish";
  }

  read(operationId: string): PatchTempRecord | undefined {
    assertOperationId(operationId);
    this.#assertDirectory();
    const filePath = this.#recordPath(operationId);
    if (!tryLstat(filePath)) return undefined;
    const { bytes, stat } = readBoundedWorkspaceFile(filePath, recordCap);
    assertPrivate(stat, 0o600);
    const current = lstatSync(filePath, { bigint: true });
    assertPrivate(current, 0o600);
    assertIdentity(fileIdentity(current), fileIdentity(stat));
    const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as PatchTempRecord;
    this.#validateRecord(record);
    if (record.operationId !== operationId) throw new Error("Patch record operation ID changed");
    return record;
  }

  #removeRecord(record: PatchTempRecord): void {
    this.#assertRecorded(record);
    unlinkSync(this.#recordPath(record.operationId));
    syncPatchDirectory(this.#directory);
  }

  #assertRecorded(record: PatchTempRecord): void {
    const current = this.read(record.operationId);
    if (!current || JSON.stringify(current) !== JSON.stringify(record)) throw new Error("Patch temp record changed");
  }

  #snapshot(filePath: string): { identity: WorkspaceFileIdentity; sha256: string } {
    const relativePath = path.relative(this.#root, filePath);
    const resolved = this.#resolver.resolve(relativePath);
    const bytes = this.#resolver.readResolvedFile(resolved);
    return { identity: fileIdentity(resolved), sha256: hash(bytes) };
  }

  #assertFile(filePath: string, expected: WorkspaceFileIdentity, expectedHash: string): void {
    const current = this.#snapshot(filePath);
    assertIdentity(current.identity, expected);
    assertMetadata(current.identity, expected);
    if (current.sha256 !== expectedHash) throw new Error("Recorded patch file content changed");
  }

  #writeRecord(record: PatchTempRecord): void {
    this.#validateRecord(record);
    this.#assertDirectory();
    this.#assertCapacity(1);
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
    if (bytes.length > recordCap) throw new Error("Patch temp record exceeds byte cap");
    const temporaryPath = path.join(this.#directory, `.${record.operationId}.json.${randomUUID()}.tmp`);
    const fd = openSync(temporaryPath, "wx", 0o600);
    try { writeAll(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    this.#hooks.beforeRecordRename?.(record, temporaryPath);
    this.#assertDirectory();
    renameSync(temporaryPath, this.#recordPath(record.operationId));
    syncPatchDirectory(this.#directory);
  }

  #cleanupRecordWriteTemps(operationId: string): void {
    this.#assertCapacity();
    const directory = opendirSync(this.#directory, { bufferSize: 1 });
    let removed = false;
    try {
      let entry;
      while ((entry = directory.readSync()) !== null) {
        const prefix = `.${operationId}.json.`;
        if (!entry.name.startsWith(prefix) || !entry.name.endsWith(".tmp")) continue;
        const writeId = entry.name.slice(prefix.length, -4);
        if (!uuidPattern.test(writeId)) continue;
        const candidate = path.join(this.#directory, entry.name);
        const { bytes, stat } = readBoundedWorkspaceFile(candidate, recordCap);
        assertPrivate(stat, 0o600);
        const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as PatchTempRecord;
        this.#validateRecord(record);
        if (record.operationId !== operationId) throw new Error("Registry write temp operation changed");
        const rechecked = lstatSync(candidate, { bigint: true });
        assertIdentity(fileIdentity(rechecked), fileIdentity(stat));
        assertPrivate(rechecked, 0o600);
        unlinkSync(candidate);
        removed = true;
      }
    } finally { directory.closeSync(); }
    if (removed) syncPatchDirectory(this.#directory);
  }

  #validateRecord(record: PatchTempRecord): void {
    if (typeof record !== "object" || record === null || Array.isArray(record)) throw new Error("Invalid patch temp record");
    const allowed = new Set(["version", "operationId", "phase", "targetPath", "temporaryPath", "relativePath", "targetIdentity", "preimageSha256", "postimageSha256", "temporaryIdentity"]);
    if (Object.keys(record).some((key) => !allowed.has(key))) throw new Error("Unknown patch temp record field");
    assertOperationId(record.operationId);
    if (record.version !== 1 || (record.phase !== "reserved" && record.phase !== "temp_synced")) throw new Error("Invalid patch temp record phase");
    if (typeof record.relativePath !== "string" || !record.relativePath || path.isAbsolute(record.relativePath) || record.relativePath.includes("\0") || typeof record.targetPath !== "string" || typeof record.temporaryPath !== "string") throw new Error("Invalid patch record paths");
    const target = path.resolve(this.#root, record.relativePath);
    const relative = path.relative(this.#root, target);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || target !== record.targetPath) throw new Error("Patch record target escapes workspace");
    const expectedTemp = path.join(path.dirname(target), `.nexora-patch-${path.basename(target)}.${record.operationId}.tmp`);
    if (record.temporaryPath !== expectedTemp || !digestPattern.test(record.preimageSha256) || !digestPattern.test(record.postimageSha256)) throw new Error("Invalid exact patch temp path or hash");
    validateIdentity(record.targetIdentity);
    if (record.temporaryIdentity) validateIdentity(record.temporaryIdentity);
    if ((record.phase === "temp_synced") !== Boolean(record.temporaryIdentity)) throw new Error("Patch temp phase/identity mismatch");
  }

  #ensureDirectory(): void {
    this.#resolver.resolveDirectory(".");
    if (!tryLstat(this.#directory)) {
      mkdirSync(this.#directory, { mode: 0o700 });
      syncPatchDirectory(this.#root);
    }
    const stat = lstatSync(this.#directory, { bigint: true });
    if (!stat.isDirectory()) throw new Error("Patch temp registry must be a private directory");
    assertPrivate(stat, 0o700);
    if (this.#directoryIdentity) assertIdentity(fileIdentity(stat), this.#directoryIdentity);
    else this.#directoryIdentity = fileIdentity(stat);
    syncPatchDirectory(this.#directory);
  }

  #assertDirectory(): void {
    this.#resolver.resolveDirectory(".");
    const stat = lstatSync(this.#directory, { bigint: true });
    if (!stat.isDirectory()) throw new Error("Patch registry directory changed");
    assertPrivate(stat, 0o700);
    if (!this.#directoryIdentity) this.#directoryIdentity = fileIdentity(stat);
    assertIdentity(fileIdentity(stat), this.#directoryIdentity);
    assertMetadata(fileIdentity(stat), this.#directoryIdentity);
  }

  #assertCapacity(additionalEntries = 0): void {
    this.#assertDirectory();
    const directory = opendirSync(this.#directory, { bufferSize: 1 });
    try {
      let count = 0;
      while (directory.readSync() !== null) {
        if (++count + additionalEntries > maxRegistryEntries) throw new Error("Patch temp registry entry cap exceeded");
      }
    } finally { directory.closeSync(); }
  }

  #recordPath(operationId: string): string { assertOperationId(operationId); return path.join(this.#directory, `${operationId}.json`); }
}

export function syncPatchDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isDirectory()) throw new Error("Directory sync target is not a directory");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function fileIdentity(value: WorkspaceFileIdentity | BigIntStats): WorkspaceFileIdentity {
  if ("device" in value) return { device: value.device, inode: value.inode, mode: value.mode, uid: value.uid, gid: value.gid };
  return { device: value.dev.toString(), inode: value.ino.toString(), mode: Number(value.mode & 0o7777n), uid: value.uid.toString(), gid: value.gid.toString() };
}

function validateIdentity(value: WorkspaceFileIdentity): void {
  if (!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== "device,gid,inode,mode,uid") throw new Error("Invalid patch file identity");
  for (const key of ["device", "inode", "uid", "gid"] as const) {
    if (typeof value[key] !== "string" || !/^(0|[1-9][0-9]{0,30})$/.test(value[key])) throw new Error("Invalid bigint patch identity");
  }
  if (value.inode === "0" || !Number.isInteger(value.mode) || value.mode < 0 || value.mode > 0o7777) throw new Error("Invalid patch metadata");
}

function assertIdentity(current: WorkspaceFileIdentity, expected: WorkspaceFileIdentity): void {
  if (current.device !== expected.device || current.inode !== expected.inode) throw new Error("Recorded patch file identity changed");
}

function assertMetadata(current: WorkspaceFileIdentity, expected: WorkspaceFileIdentity): void {
  if (current.mode !== expected.mode || current.uid !== expected.uid || current.gid !== expected.gid) throw new Error("Exact patch metadata preservation failed");
}

function assertRegular(stat: BigIntStats): void {
  if (!stat.isFile() || stat.nlink !== 1n || stat.ino === 0n) throw new Error("Patch file is not a regular single-link stable inode");
}

function assertPrivate(stat: BigIntStats, mode: number): void {
  if (stat.isSymbolicLink() || stat.ino === 0n || Number(stat.mode & 0o7777n) !== mode || (process.getuid && stat.uid !== BigInt(process.getuid()))) throw new Error("Patch registry path is not private and owned by this user");
  if (stat.isFile() && stat.nlink !== 1n) throw new Error("Patch registry record is hard-linked");
}

function assertOperationId(value: string): void { if (typeof value !== "string" || !uuidPattern.test(value)) throw new Error("Invalid exact patch operation ID"); }
function hash(bytes: Uint8Array): string { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const count = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (count <= 0) throw new Error("Patch temp write made no progress");
    offset += count;
  }
}
function tryLstat(filePath: string): BigIntStats | undefined {
  try { return lstatSync(filePath, { bigint: true }); } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}
