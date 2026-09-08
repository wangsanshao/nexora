import type {
  ActivityRef,
  AgentItemId,
  CommandId,
  CorrelationId,
  EventId,
  IsoTimestamp,
  ModelItemId,
  RecordId,
  ThreadId,
  TurnId,
} from "./model.js";

export interface CommandEnvelope<C> {
  readonly schemaVersion: 1;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | null;
  readonly activitySequence: number;
  readonly issuedAt: IsoTimestamp;
  readonly causationId: ActivityRef | null;
  readonly correlationId: CorrelationId;
  readonly command: C;
}

export interface EventEnvelope<E> {
  readonly schemaVersion: 1;
  readonly eventId: EventId;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | null;
  readonly itemId: ModelItemId | AgentItemId | null;
  readonly activitySequence: number;
  readonly occurredAt: IsoTimestamp;
  readonly causationId: ActivityRef;
  readonly correlationId: CorrelationId;
  readonly event: E;
}

export interface DurableEnvelope<R> {
  readonly storageSchemaVersion: 1;
  readonly recordId: RecordId;
  readonly recordSequence: number;
  readonly threadId: ThreadId;
  readonly recordedAt: IsoTimestamp;
  readonly causationId: ActivityRef;
  readonly correlationId: CorrelationId;
  readonly payload: R;
}

export function assertPositiveSafeSequence(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
}
