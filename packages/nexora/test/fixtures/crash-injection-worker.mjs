import { writeFileSync } from "node:fs";

import { SegmentedThreadJournal } from "../../dist/adapters/persistence/segmented-thread-journal.js";
import { threadJournalSegmentPath } from "../../dist/adapters/persistence/state-directory.js";
import { commandId, commandRef, correlationId, recordId, threadId, turnId } from "../../dist/domain/model.js";

// Crash-injection worker. It drives the real production journal write protocol
// (append → barrier → rotation → manifest publish) against the compiled `dist`
// build, then parks at a named window. The test host reads the checkpoint line
// off stdout and SIGKILLs this process; nothing here flushes on exit, so the
// on-disk state is exactly what the window left behind.
//
// argv: <scenario> <stateRoot>

const [scenario, stateRoot] = process.argv.slice(2);
const THREAD_ID = threadId("crash-thread");
const CORRELATION_ID = correlationId("crash-correlation");
const TURN_ID = turnId("crash-turn");

function record(sequence) {
  const payload = sequence === 1
    ? { type: "thread.created", configRevision: "crash-config-v1" }
    : sequence === 2
      ? { type: "turn.queued", turnId: TURN_ID }
      : { type: "turn.phaseChanged", turnId: TURN_ID, from: "queued", to: "preparing" };
  return {
    storageSchemaVersion: 1,
    recordId: recordId(`crash-record-${sequence}`),
    recordSequence: sequence,
    threadId: THREAD_ID,
    recordedAt: new Date().toISOString(),
    causationId: commandRef(commandId(`crash-command-${sequence}`)),
    correlationId: CORRELATION_ID,
    payload,
  };
}

function openJournal(options = {}) {
  return new SegmentedThreadJournal(THREAD_ID, stateRoot, { durabilityHooks: {}, ...options });
}

async function checkpoint(window) {
  const line = `${JSON.stringify({ type: "checkpoint", scenario, window })}\n`;
  await new Promise((resolve, reject) => process.stdout.write(line, (error) => error ? reject(error) : resolve()));
  // Park forever without an unsettled top-level await (Node would exit with
  // code 13 on an unresolved top-level await). The test host SIGKILLs us.
  setInterval(() => undefined, 1_000_000);
}

try {
  if (scenario === "append-unsynced") {
    const journal = openJournal();
    journal.append(record(1));
    journal.append(record(2));
    journal.append(record(3));
    await checkpoint("after-append-unsynced");
  } else if (scenario === "barrier-synced") {
    const journal = openJournal();
    journal.append(record(1));
    journal.append(record(2));
    journal.append(record(3));
    journal.barrier({ throughRecordSequence: 3 });
    await checkpoint("after-barrier-synced");
  } else if (scenario === "rotation-synced") {
    const journal = openJournal({ maxSegmentRecords: 1 });
    journal.append(record(1));
    journal.append(record(2));
    journal.append(record(3));
    journal.barrier({ throughRecordSequence: 3 });
    await checkpoint("after-rotation-barrier");
  } else if (scenario === "partial-tail") {
    const journal = openJournal();
    journal.append(record(1));
    journal.barrier({ throughRecordSequence: 1 });
    // Simulate a torn append: a half-written line with no trailing newline in
    // the active segment. Recovery must discard it and keep the barrier prefix.
    writeFileSync(threadJournalSegmentPath(stateRoot, THREAD_ID, "0000000000000001"), '{"recordSequence":2,"torn', { flag: "a" });
    await checkpoint("after-partial-tail");
  } else {
    throw new Error(`Unknown crash-injection scenario: ${scenario}`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
}
