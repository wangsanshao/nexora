import { DeterministicIdSource, FakeClock } from "@nexora-codeworks/testkit";

import type { ThreadRecord } from "../../src/domain/records.js";
import type { ThreadRecordPayload } from "../../src/domain/records.js";
import {
  commandId,
  commandRef,
  correlationId,
  recordId,
  threadId,
  type ThreadId,
} from "../../src/domain/model.js";

export const FIXTURE_THREAD_ID = threadId("thread-1");

export interface RecordFactory {
  readonly threadId: ThreadId;
  record(payload: ThreadRecordPayload): ThreadRecord;
}

export function createRecordFactory(options: { thread?: ThreadId } = {}): RecordFactory {
  const ids = new DeterministicIdSource("record", 1);
  const commands = new DeterministicIdSource("command", 1);
  const clock = new FakeClock("2026-01-01T00:00:00.000Z");
  const fixtureThreadId = options.thread ?? FIXTURE_THREAD_ID;
  let sequence = 0;

  return {
    threadId: fixtureThreadId,
    record(payload) {
      sequence += 1;
      const recordedAt = clock.now().toISOString();
      clock.advanceBy(1_000);
      return {
        storageSchemaVersion: 1,
        recordId: recordId(ids.next()),
        recordSequence: sequence,
        threadId: fixtureThreadId,
        recordedAt,
        causationId: commandRef(commandId(commands.next())),
        correlationId: correlationId("correlation-1"),
        payload,
      };
    },
  };
}
