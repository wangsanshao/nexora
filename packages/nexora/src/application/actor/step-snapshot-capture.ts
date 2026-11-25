import {
  DomainRecordError,
  isTerminalTurnStatus,
  type IsoTimestamp,
  type SamplingStepId,
  type ThreadState,
  type TurnId,
} from "../../domain/model.js";
import {
  assertStepSnapshotMatchesThreadState,
  orderContextFragments,
  parseStepSnapshot,
  parseStoredStepSnapshot,
  type StepSnapshot,
  type StepSnapshotLimits,
  type ValidatedStepSnapshot,
} from "../../domain/step-snapshot.js";

export interface StepSnapshotMaterialSourceRequest {
  readonly state: ThreadState;
  readonly turnId: TurnId;
  readonly stepId: SamplingStepId;
  readonly ordinal: number;
  readonly capturedAt: IsoTimestamp;
}

export type StepSnapshotMaterial = {
  readonly model: StepSnapshot["model"];
  readonly tools: StepSnapshot["tools"];
  readonly environment: StepSnapshot["environment"];
  readonly context: Omit<StepSnapshot["context"], "consumedSteerItemIds"> & {
    readonly consumedSteerItemIds?: never;
  };
  readonly policyRevision: string;
  readonly id?: never;
  readonly capturedAt?: never;
  readonly configRevision?: string;
  readonly limits?: never;
};

export type StepSnapshotMaterialSource = (
  request: StepSnapshotMaterialSourceRequest,
) => StepSnapshotMaterial;

export class StepSnapshotCaptureError extends Error {
  constructor(cause: unknown) {
    super("StepSnapshot material source failed", { cause });
    this.name = "StepSnapshotCaptureError";
  }
}

/**
 * A snapshot was rejected by the runtime limits (e.g. too many tools, schemas
 * or fragments). Carried through to the Turn runner so the failure can surface
 * a specific, actionable code instead of the generic `turn_task_failed`.
 */
export class StepSnapshotLimitError extends Error {
  readonly code = "step_snapshot_limit_exceeded";
  constructor(message: string) {
    super(message);
    this.name = "StepSnapshotLimitError";
  }
}

export function captureStepSnapshot(
  request: StepSnapshotMaterialSourceRequest,
  material: StepSnapshotMaterial,
  limits: StepSnapshotLimits,
): ValidatedStepSnapshot {
  assertCaptureRequest(request);

  let runtimeSnapshot: ReturnType<typeof parseStepSnapshot>;
  try {
    runtimeSnapshot = parseStepSnapshot(
      {
        id: request.stepId,
        capturedAt: request.capturedAt,
        model: material.model,
        tools: material.tools,
        environment: material.environment,
        context: {
          windowId: material.context.windowId,
          itemIds: material.context.itemIds,
          consumedSteerItemIds: request.state.pendingSteers.map(({ itemId }) => itemId),
          // The single place fragment order is decided; materials may list them in any order.
          fragments: orderContextFragments(material.context.fragments),
          estimatedTokens: material.context.estimatedTokens,
          compactionCheckpointId: material.context.compactionCheckpointId,
        },
        configRevision: material.configRevision ?? request.state.thread.configRevision,
        policyRevision: material.policyRevision,
      },
      limits,
    );
  } catch (error) {
    if (error instanceof RangeError) throw new StepSnapshotLimitError(error.message);
    throw error;
  }
  assertStepSnapshotMatchesThreadState(runtimeSnapshot, request.state, request.turnId);
  return parseStoredStepSnapshot(runtimeSnapshot);
}

function assertCaptureRequest(request: StepSnapshotMaterialSourceRequest): void {
  if (!Number.isSafeInteger(request.ordinal) || request.ordinal <= 0) {
    throw new RangeError("SamplingStep ordinal must be a positive safe integer");
  }

  const turn = request.state.turns.find(({ id }) => id === request.turnId);
  if (!turn) {
    throw new DomainRecordError(`StepSnapshot target Turn does not exist: ${request.turnId}`);
  }
  if (
    request.state.thread.lifecycle !== "active" ||
    request.state.thread.activeTurnId !== request.turnId ||
    turn.threadId !== request.state.thread.id ||
    isTerminalTurnStatus(turn.status)
  ) {
    throw new DomainRecordError(`StepSnapshot target Turn is not active: ${request.turnId}`);
  }
}
