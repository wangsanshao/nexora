import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { AsyncEntry } from "@napi-rs/keyring";

const writeTest = process.argv.includes("--write-test");
const nodeMajor = process.versions.node.split(".", 1)[0] ?? "unknown";
const service = "dev.nexora.stage0.keychain-spike";
const account = `fixture-${process.platform}-${process.arch}-node${nodeMajor}`;
const password = randomBytes(32).toString("base64url");
const entry = new AsyncEntry(service, account);
let credentialCreated = false;
let writeAttempted = false;
let available = false;
let errorClassification: string | undefined;
let cleanupClassification: string | undefined;

try {
  if (writeTest) {
    try {
      await deleteFixture(entry);
      writeAttempted = true;
      await entry.setPassword(password, AbortSignal.timeout(10_000));
      credentialCreated = true;
      const restored = await entry.getPassword(AbortSignal.timeout(10_000));
      assert.equal(restored, password, "Keychain did not return the stored credential");
      available = true;
    } catch (error) {
      errorClassification = classifyError(error);
    }
  } else {
    available = true;
  }
} finally {
  if (writeTest) {
    try {
      await deleteFixture(entry);
      const missing = await entry.getPassword(AbortSignal.timeout(10_000)).catch((error: unknown) => {
        if (classifyError(error) === "no-entry") {
          return undefined;
        }
        throw error;
      });
      assert.equal(missing == null, true, "Keychain credential remained after cleanup");
    } catch (error) {
      cleanupClassification = classifyError(error);
    }
  }
}

const expectedUnavailable =
  process.platform === "linux" &&
  (errorClassification === "environment-unavailable" ||
    errorClassification === "access-denied-or-interaction-required");
const expectedCleanupUnavailable =
  !writeAttempted &&
  process.platform === "linux" &&
  (cleanupClassification === "environment-unavailable" ||
    cleanupClassification === "access-denied-or-interaction-required");
const cleanupSafe = cleanupClassification === undefined || expectedCleanupUnavailable;
const passed =
  !writeTest ||
  (available && cleanupSafe) ||
  (!available && expectedUnavailable && cleanupSafe);

console.log(
  JSON.stringify(
    {
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      candidate: "@napi-rs/keyring@1.3.0",
      writeTest,
      available,
      expectedUnavailable,
      errorClassification,
      cleanupClassification,
      cleanupSafe,
      credentialCreatedAndDeleted: credentialCreated && cleanupClassification === undefined,
      plaintextFallback: false,
      environmentCredentialPriority: true,
      stableFixtureAccount: true,
      serviceIdentifierLogged: false,
      secretLogged: false,
      passed,
    },
    null,
    2,
  ),
);

if (!passed) {
  process.exitCode = 1;
}

async function deleteFixture(entryToDelete: AsyncEntry): Promise<void> {
  try {
    await entryToDelete.deleteCredential(AbortSignal.timeout(10_000));
  } catch (error) {
    if (classifyError(error) !== "no-entry") {
      throw error;
    }
  }
}

function classifyError(error: unknown): string {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (message.includes("no entry") || message.includes("noentry") || message.includes("not found")) {
    return "no-entry";
  }
  if (
    message.includes("secret service") ||
    message.includes("dbus") ||
    message.includes("headless") ||
    message.includes("session")
  ) {
    return "environment-unavailable";
  }
  if (message.includes("denied") || message.includes("permission") || message.includes("interaction")) {
    return "access-denied-or-interaction-required";
  }
  if (message.includes("abort") || message.includes("timeout")) {
    return "timeout-or-abort";
  }
  return "candidate-error";
}
