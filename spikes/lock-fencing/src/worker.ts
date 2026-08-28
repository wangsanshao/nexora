import { open } from "node:fs/promises";
import path from "node:path";

import {
  acquireLock,
  assertOwnership,
  LockHeldError,
  type LockHandle,
  releaseLock,
  withMutation,
} from "./lock.js";

interface Command {
  id: number;
  type: "acquire" | "append" | "barrier" | "check" | "release";
}

const threadDirectory = readRequiredEnvironment("NEXORA_LOCK_THREAD_DIRECTORY");
const ownerLabel = readRequiredEnvironment("NEXORA_LOCK_OWNER_LABEL");
if (!process.send) {
  throw new Error("Lock worker requires IPC");
}

let handle: LockHandle | undefined;
let terminalFailure = false;
let commandQueue = Promise.resolve();

process.on("message", (message: Command) => {
  commandQueue = commandQueue.then(() => handleCommand(message));
});
process.send({ type: "ready" });

async function handleCommand(command: Command): Promise<void> {
  try {
    if (terminalFailure && command.type !== "release") {
      throw new Error("Writer is in terminal failure");
    }
    switch (command.type) {
      case "acquire":
        handle = await acquireLock(threadDirectory, ownerLabel);
        respond(command.id, { status: "acquired", handle });
        return;
      case "append":
        await runWithHandle(async (current) => {
          await withMutation(current, async () => {
            const journal = await open(path.join(threadDirectory, "journal.jsonl"), "a", 0o600);
            try {
              await journal.writeFile(`${JSON.stringify({ ownerLabel, generation: current.generation })}\n`);
            } finally {
              await journal.close();
            }
          });
        });
        respond(command.id, { status: "appended" });
        return;
      case "barrier":
        await runWithHandle(async (current) => {
          await withMutation(current, async () => {
            const journal = await open(path.join(threadDirectory, "journal.jsonl"), "a", 0o600);
            try {
              await journal.sync();
            } finally {
              await journal.close();
            }
          });
        });
        respond(command.id, { status: "barrier" });
        return;
      case "check":
        await runWithHandle(assertOwnership);
        respond(command.id, { status: "owner" });
        return;
      case "release":
        await runWithHandle(releaseLock);
        handle = undefined;
        respond(command.id, { status: "released" });
        return;
    }
  } catch (error) {
    if (!(error instanceof LockHeldError)) {
      terminalFailure = true;
    }
    respond(command.id, {
      status: error instanceof LockHeldError ? "locked" : "error",
      error: error instanceof Error ? { name: error.name, message: error.message } : { name: "Error", message: String(error) },
    });
  }
}

async function runWithHandle(operation: (current: LockHandle) => Promise<void>): Promise<void> {
  if (!handle) {
    throw new Error("Worker does not own the lock");
  }
  await operation(handle);
}

function respond(id: number, result: unknown): void {
  process.send?.({ type: "response", id, result });
}

function readRequiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}
