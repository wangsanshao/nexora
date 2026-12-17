import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";

import { SegmentedThreadJournal } from "../../../src/adapters/persistence/segmented-thread-journal.js";
import { threadId } from "../../../src/domain/model.js";

/**
 * Crash-injection harness (SIGKILL) for the production journal write protocol.
 *
 * This proves the recovery code path: after the writer is killed at a named
 * window, `SegmentedThreadJournal.readRecords` must replay the longest
 * contiguous valid prefix, never a torn record, and never treat middle
 * corruption as recoverable. SIGKILL leaves the page cache intact, so this is
 * NOT os-crash evidence; the os-crash claim rests on the F_FULLFSYNC primitive
 * semantics recorded in ADR-0057 and the static matrix in os-crash-evidence.ts.
 */

const THREAD_ID = threadId("crash-thread");
const workerPath = fileURLToPath(new URL("../../fixtures/crash-injection-worker.mjs", import.meta.url));
const distJournalPath = fileURLToPath(new URL("../../../dist/adapters/persistence/segmented-thread-journal.js", import.meta.url));

let tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  tempRoots = [];
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-crash-injection-"));
  tempRoots.push(root);
  return root;
}

async function crashAt(scenario: string): Promise<string> {
  const root = tempRoot();
  const subprocess = execa(process.execPath, [workerPath, scenario, root], {
    stderr: "pipe",
    stdout: "pipe",
    buffer: false,
    reject: false,
  });
  const checkpoint = await waitForCheckpoint(subprocess);
  expect(checkpoint.window).toBeTruthy();
  subprocess.kill("SIGKILL");
  const result = await subprocess;
  expect(result.signal).toBe("SIGKILL");
  return root;
}

function waitForCheckpoint(subprocess: Pick<ReturnType<typeof execa>, "nodeChildProcess">): Promise<{ scenario: string; window: string }> {
  return new Promise((resolve, reject) => {
    let buffered = "";
    let stderrTail = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("crash-injection worker checkpoint timed out"));
    }, 10_000);
    const onData = (chunk: Buffer | string) => {
      buffered += chunk.toString();
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        try {
          const message = JSON.parse(line) as { type?: string; scenario?: string; window?: string };
          if (message.type === "checkpoint" && typeof message.window === "string") {
            cleanup();
            resolve({ scenario: message.scenario ?? "", window: message.window });
            return;
          }
        } catch {
          // Partial or non-JSON line; wait for the rest.
        }
      }
    };
    const onStderr = (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-2000);
    };
    const onExit = () => {
      cleanup();
      reject(new Error(`crash-injection worker exited before reaching its checkpoint: ${stderrTail}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      subprocess.nodeChildProcess.stdout?.off("data", onData);
      subprocess.nodeChildProcess.stderr?.off("data", onStderr);
      subprocess.nodeChildProcess.off("exit", onExit);
    };
    subprocess.nodeChildProcess.stdout?.on("data", onData);
    subprocess.nodeChildProcess.stderr?.on("data", onStderr);
    subprocess.nodeChildProcess.once("exit", onExit);
  });
}

describe.skipIf(!existsSync(distJournalPath))("crash-injection harness (requires pnpm build)", () => {
  it("recovers the append-unsynced window as a complete prefix, never a torn record", async () => {
    const root = await crashAt("append-unsynced");
    const records = SegmentedThreadJournal.readRecords(THREAD_ID, root);
    expect(records.map((record) => record.recordSequence)).toEqual([1, 2, 3]);
  });

  it("recovers every barrier-confirmed record after a crash", async () => {
    const root = await crashAt("barrier-synced");
    const records = SegmentedThreadJournal.readRecords(THREAD_ID, root);
    expect(records.map((record) => record.recordSequence)).toEqual([1, 2, 3]);
  });

  it("recovers the full prefix across segment rotation after a crash", async () => {
    const root = await crashAt("rotation-synced");
    const records = SegmentedThreadJournal.readRecords(THREAD_ID, root);
    expect(records.map((record) => record.recordSequence)).toEqual([1, 2, 3]);
  });

  it("discards a torn tail and keeps only the barrier-confirmed prefix", async () => {
    const root = await crashAt("partial-tail");
    const records = SegmentedThreadJournal.readRecords(THREAD_ID, root);
    expect(records.map((record) => record.recordSequence)).toEqual([1]);
  });
});
