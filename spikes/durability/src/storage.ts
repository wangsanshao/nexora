import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";

export interface JournalRecord {
  artifact?: { hash: string; path: string; size: number };
  sequence: number;
  type: string;
}

export async function ensureDirectory(directory: string): Promise<boolean> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return await syncDirectory(path.dirname(directory));
}

export async function syncDirectory(directory: string): Promise<boolean> {
  if (process.env.NEXORA_DURABILITY_FORCE_DIRECTORY_SYNC_UNSUPPORTED === "1") {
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

export async function writeAndSync(filePath: string, content: string | Buffer): Promise<void> {
  const handle = await open(filePath, "w", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function appendJournal(
  journalPath: string,
  record: JournalRecord,
  options: { sync: boolean },
): Promise<void> {
  const handle = await open(journalPath, "a", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    if (options.sync) {
      await handle.sync();
    }
  } finally {
    await handle.close();
  }
}

export async function publishArtifact(
  artifactDirectory: string,
  content: Buffer,
  options: { publish: boolean; syncDirectoryEntry: boolean },
): Promise<{ finalPath: string; hash: string; size: number; temporaryPath: string; directorySyncSupported: boolean }> {
  await mkdir(artifactDirectory, { recursive: true, mode: 0o700 });
  const artifactDirectoryEntrySynced = await syncDirectory(path.dirname(artifactDirectory));
  const hash = createHash("sha256").update(content).digest("hex");
  const finalPath = path.join(artifactDirectory, `${hash}.bin`);
  const temporaryPath = path.join(artifactDirectory, `.${hash}.${randomUUID()}.tmp`);
  await writeAndSync(temporaryPath, content);
  let directorySyncSupported = artifactDirectoryEntrySynced;
  if (options.publish) {
    await rename(temporaryPath, finalPath);
    if (options.syncDirectoryEntry) {
      directorySyncSupported &&= await syncDirectory(artifactDirectory);
    }
  }
  return { finalPath, hash, size: content.byteLength, temporaryPath, directorySyncSupported };
}

export async function publishManifest(
  stateDirectory: string,
  generation: number,
  options: { renameIntoPlace: boolean; syncDirectoryEntry: boolean },
): Promise<{ directorySyncSupported: boolean; finalPath: string; temporaryPath: string }> {
  const finalPath = path.join(stateDirectory, "manifest.json");
  const temporaryPath = path.join(stateDirectory, `.manifest.${generation}.${randomUUID()}.tmp`);
  await writeAndSync(temporaryPath, `${JSON.stringify({ generation })}\n`);
  let directorySyncSupported = false;
  if (options.renameIntoPlace) {
    await rename(temporaryPath, finalPath);
    if (options.syncDirectoryEntry) {
      directorySyncSupported = await syncDirectory(stateDirectory);
    }
  }
  return { directorySyncSupported, finalPath, temporaryPath };
}

export async function recoverJournal(journalPath: string): Promise<JournalRecord[]> {
  let content: string;
  try {
    content = await readFile(journalPath, "utf8");
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  }
  const lines = content.split("\n");
  const hasTrailingNewline = lines.at(-1) === "";
  if (hasTrailingNewline) {
    lines.pop();
  } else {
    lines.pop();
  }
  const records: JournalRecord[] = [];
  for (const line of lines) {
    let record: JournalRecord;
    try {
      record = JSON.parse(line) as JournalRecord;
    } catch {
      throw new Error("Journal contains middle corruption");
    }
    if (record.sequence !== records.length + 1) {
      throw new Error("Journal sequence is not continuous");
    }
    records.push(record);
  }
  return records;
}

export async function readManifestGeneration(stateDirectory: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path.join(stateDirectory, "manifest.json"), "utf8")) as {
      generation?: unknown;
    };
    if (!Number.isSafeInteger(parsed.generation) || (parsed.generation as number) <= 0) {
      throw new Error("Manifest generation is invalid");
    }
    return parsed.generation as number;
  } catch (error) {
    if (readErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function readErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof Reflect.get(error, "code") === "string"
    ? (Reflect.get(error, "code") as string)
    : undefined;
}
