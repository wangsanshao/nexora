import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";

import { sha256 } from "./patch.js";
import {
  publishRecordedTemp,
  reserveTempRecord,
  TempRegistryUnsupportedError,
  writeAndSyncRecordedTemp,
} from "./temp-registry.js";

const targetPath = readRequiredEnvironment("NEXORA_PATCH_CRASH_TARGET");
const registryDirectory = readRequiredEnvironment("NEXORA_PATCH_REGISTRY_DIRECTORY");
const scenario = readRequiredEnvironment("NEXORA_PATCH_CRASH_SCENARIO");
if (!process.send) {
  throw new Error("Patch crash worker requires IPC");
}

const originalBytes = await readFile(targetPath);
const postimage = Buffer.from("crash postimage\n");

try {
  let record = await reserveTempRecord(
    registryDirectory,
    targetPath,
    sha256(originalBytes),
    sha256(postimage),
    randomOperationId(),
    scenario === "record-temp-synced"
      ? async () => await checkpoint("record-temp-synced")
      : undefined,
  );
  if (scenario === "reserved") {
    await checkpoint(record.operationId);
  }

  const metadata = await lstat(targetPath);
  record = await writeAndSyncRecordedTemp(
    registryDirectory,
    record,
    postimage,
    metadata.mode,
    scenario === "temp-before-record-update"
      ? async () => await checkpoint(record.operationId)
      : undefined,
  );
  if (scenario === "temp-synced") {
    await checkpoint(record.operationId);
  }

  await publishRecordedTemp(record);
  await checkpoint(record.operationId);
} catch (error) {
  if (error instanceof TempRegistryUnsupportedError) {
    process.send({ type: "unsupported", reason: error.message });
  } else {
    throw error;
  }
}

async function checkpoint(operationId: string): Promise<never> {
  process.send?.({ type: "checkpoint", operationId, scenario });
  return await new Promise(() => {
    setInterval(() => undefined, 1_000);
  });
}

function randomOperationId(): string {
  return randomUUID();
}

function readRequiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}
