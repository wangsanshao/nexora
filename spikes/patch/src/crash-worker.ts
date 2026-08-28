import { lstat } from "node:fs/promises";

import { createSyncedPatchTempForCrashTest } from "./patch.js";

const targetPath = process.env.NEXORA_PATCH_CRASH_TARGET;
if (!targetPath || !process.send) {
  throw new Error("Patch crash worker requires target path and IPC");
}

const metadata = await lstat(targetPath);
const temporaryPath = await createSyncedPatchTempForCrashTest(
  targetPath,
  Buffer.from("crash postimage\n"),
  metadata.mode,
);
process.send({ type: "checkpoint", temporaryPath });
setInterval(() => undefined, 1_000);
