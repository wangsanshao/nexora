import { describe, expect, expectTypeOf, it } from "vitest";

import {
  StepSnapshotCaptureError,
  captureStepSnapshot,
  type StepSnapshotMaterial,
  type StepSnapshotMaterialSource,
  type StepSnapshotMaterialSourceRequest,
} from "../../../src/application/actor/step-snapshot-capture.js";
import {
  DomainRecordError,
  modelItemId,
  samplingStepId,
  threadId,
  turnId,
  type ModelItemId,
  type ThreadState,
  type TurnStatus,
} from "../../../src/domain/model.js";
import {
  STORED_STEP_SNAPSHOT_LIMITS,
  isValidatedStepSnapshot,
  type StepSnapshotLimits,
} from "../../../src/domain/step-snapshot.js";
import {
  TEST_STEP_SNAPSHOT_LIMITS,
  createCaptureMaterial,
} from "../../fixtures/step-snapshot-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-captured");
const CAPTURED_AT = "2026-09-01T00:00:05.000Z";

interface ThreadStateOptions {
  readonly configRevision?: string;
  readonly modelItemIds?: readonly ModelItemId[];
  readonly pendingSteerItemIds?: readonly ModelItemId[];
  readonly pendingSteerTurnId?: ReturnType<typeof turnId>;
  readonly activeTurnId?: ReturnType<typeof turnId> | null;
  readonly turnStatus?: TurnStatus;
  readonly includeTargetTurn?: boolean;
}

function createThreadState(options: ThreadStateOptions = {}): ThreadState {
  const modelItemIds = options.modelItemIds ?? [];
  const pendingSteerItemIds = options.pendingSteerItemIds ?? [];
  return {
    thread: {
      id: THREAD_ID,
      lifecycle: "active",
      activeTurnId: options.activeTurnId === undefined ? TURN_ID : options.activeTurnId,
      createdAt: "2026-09-01T00:00:00.000Z",
      archivedAt: null,
      configRevision: options.configRevision ?? "config-from-state",
      lastRecordSequence: modelItemIds.length + 1,
    },
    turns:
      options.includeTargetTurn === false
        ? []
        : [
            {
              id: TURN_ID,
              threadId: THREAD_ID,
              status: options.turnStatus ?? "sampling",
              createdAt: "2026-09-01T00:00:01.000Z",
              updatedAt: "2026-09-01T00:00:04.000Z",
              recoveredFromTurnId: null,
              interruptionReason: null,
              terminalFailure: null,
            },
          ],
    samplingSteps: [],
    modelItems: modelItemIds.map((id, index) => ({
      type: "user_message" as const,
      id,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      appendedRecordSequence: index + 2,
      text: `item-${index + 1}`,
    })),
    agentItems: [],
    pendingSteers: pendingSteerItemIds.map((itemId, index) => ({
      itemId,
      turnId: options.pendingSteerTurnId ?? TURN_ID,
      enqueuedRecordSequence: index + 2,
    })),
    toolExecutions: [],
    artifactReferences: [],
    approvals: [],
    checkpoints: [],
  };
}

function createRequest(
  state: ThreadState,
  ordinal = 1,
): StepSnapshotMaterialSourceRequest {
  return {
    state,
    turnId: TURN_ID,
    stepId: STEP_ID,
    ordinal,
    capturedAt: CAPTURED_AT,
  };
}

describe("captureStepSnapshot", () => {
  it("assembles authoritative fields from the request and state, detaches, and deeply freezes", () => {
    const firstItemId = modelItemId("item-1");
    const firstSteerId = modelItemId("steer-1");
    const secondSteerId = modelItemId("steer-2");
    const state = createThreadState({
      configRevision: "config-authoritative",
      modelItemIds: [firstItemId, firstSteerId, secondSteerId],
      pendingSteerItemIds: [firstSteerId, secondSteerId],
    });
    const material = createCaptureMaterial({
      itemIds: [firstItemId, firstSteerId, secondSteerId],
    });
    const untrustedMaterial = material as unknown as Record<string, unknown>;
    untrustedMaterial["id"] = samplingStepId("source-step");
    untrustedMaterial["capturedAt"] = "2020-01-01T00:00:00.000Z";
    untrustedMaterial["configRevision"] = "config-from-source";
    (untrustedMaterial["context"] as Record<string, unknown>)["consumedSteerItemIds"] = [
      modelItemId("source-steer"),
    ];

    const snapshot = captureStepSnapshot(
      createRequest(state),
      untrustedMaterial as unknown as StepSnapshotMaterial,
      TEST_STEP_SNAPSHOT_LIMITS,
    );

    expect(snapshot).toMatchObject({
      id: STEP_ID,
      capturedAt: CAPTURED_AT,
      configRevision: "config-authoritative",
      policyRevision: "policy-1",
      tools: { visibleSpecsHash: material.tools.visibleSpecsHash },
      context: {
        itemIds: [firstItemId, firstSteerId, secondSteerId],
        consumedSteerItemIds: [firstSteerId, secondSteerId],
        fragments: [{ contentHash: material.context.fragments[0]?.contentHash }],
      },
    });
    expect(isValidatedStepSnapshot(snapshot)).toBe(true);
    expect(snapshot.model).not.toBe(material.model);
    expect(snapshot.model.parameters).not.toBe(material.model.parameters);
    expect(snapshot.tools.visibleSpecs[0]?.inputSchema).not.toBe(
      material.tools.visibleSpecs[0]?.inputSchema,
    );
    expect(snapshot.context).not.toBe(material.context);
    expect(snapshot.context.fragments[0]).not.toBe(material.context.fragments[0]);
    expect(snapshot.environment.workspaceRoots).not.toBe(material.environment.workspaceRoots);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.model.parameters)).toBe(true);
    expect(Object.isFrozen(snapshot.tools.visibleSpecs[0]?.inputSchema)).toBe(true);
    expect(Object.isFrozen(snapshot.context.fragments[0])).toBe(true);
    expect(Object.isFrozen(snapshot.environment.workspaceRoots)).toBe(true);

    const originalFragmentHash = material.context.fragments[0]?.contentHash;
    (material.model.parameters as { temperature: number }).temperature = 2;
    (material.context.fragments[0] as { contentHash: string }).contentHash = "changed";
    expect(snapshot.model.parameters).toEqual({ temperature: 0 });
    expect(snapshot.context.fragments[0]?.contentHash).toBe(originalFragmentHash);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid ordinal %s",
    (ordinal) => {
      expect(() =>
        captureStepSnapshot(
          createRequest(createThreadState(), ordinal),
          createCaptureMaterial(),
          TEST_STEP_SNAPSHOT_LIMITS,
        ),
      ).toThrow("SamplingStep ordinal must be a positive safe integer");
    },
  );

  it("requires the target Turn to exist and be active", () => {
    expect(() =>
      captureStepSnapshot(
        createRequest(createThreadState({ includeTargetTurn: false })),
        createCaptureMaterial(),
        TEST_STEP_SNAPSHOT_LIMITS,
      ),
    ).toThrow("StepSnapshot target Turn does not exist");

    expect(() =>
      captureStepSnapshot(
        createRequest(createThreadState({ activeTurnId: null })),
        createCaptureMaterial(),
        TEST_STEP_SNAPSHOT_LIMITS,
      ),
    ).toThrow("StepSnapshot target Turn is not active");

    expect(() =>
      captureStepSnapshot(
        createRequest(createThreadState({ turnStatus: "completed" })),
        createCaptureMaterial(),
        TEST_STEP_SNAPSHOT_LIMITS,
      ),
    ).toThrow("StepSnapshot target Turn is not active");
  });

  it("rejects context IDs that are unknown or out of ThreadState order", () => {
    const firstItemId = modelItemId("item-1");
    const secondItemId = modelItemId("item-2");
    const state = createThreadState({ modelItemIds: [firstItemId, secondItemId] });

    expect(() =>
      captureStepSnapshot(
        createRequest(state),
        createCaptureMaterial({ itemIds: [modelItemId("unknown")] }),
        TEST_STEP_SNAPSHOT_LIMITS,
      ),
    ).toThrow("StepSnapshot context references unknown ModelItem ID");

    expect(() =>
      captureStepSnapshot(
        createRequest(state),
        createCaptureMaterial({ itemIds: [secondItemId, firstItemId] }),
        TEST_STEP_SNAPSHOT_LIMITS,
      ),
    ).toThrow("StepSnapshot context item IDs must preserve ThreadState ModelItem order");
  });

  it("validates pending steer ownership and FIFO state relationships", () => {
    const steerId = modelItemId("steer-1");
    const state = createThreadState({
      modelItemIds: [steerId],
      pendingSteerItemIds: [steerId],
      pendingSteerTurnId: turnId("other-turn"),
    });

    expect(() =>
      captureStepSnapshot(
        createRequest(state),
        createCaptureMaterial({ itemIds: [steerId] }),
        TEST_STEP_SNAPSHOT_LIMITS,
      ),
    ).toThrow("Pending steer input must belong to the target Turn");
  });

  it("applies runtime limits before state checks", () => {
    const firstItemId = modelItemId("item-1");
    const secondItemId = modelItemId("item-2");
    const state = createThreadState({ modelItemIds: [firstItemId, secondItemId] });
    const material = createCaptureMaterial({
      itemIds: [secondItemId, firstItemId],
      parameters: { note: "x".repeat(TEST_STEP_SNAPSHOT_LIMITS.jsonValue.maxStringBytes + 1) },
    });

    expect(() => captureStepSnapshot(createRequest(state), material, TEST_STEP_SNAPSHOT_LIMITS)).toThrow(
      RangeError,
    );
  });

  it("applies storage limits after runtime and state validation", () => {
    const oversizedParameters = {
      note: "x".repeat(STORED_STEP_SNAPSHOT_LIMITS.maxParametersBytes),
    };
    const runtimeLimits: StepSnapshotLimits = {
      ...STORED_STEP_SNAPSHOT_LIMITS,
      maxParametersBytes: STORED_STEP_SNAPSHOT_LIMITS.maxParametersBytes + 1_024,
      jsonValue: {
        ...STORED_STEP_SNAPSHOT_LIMITS.jsonValue,
        maxStringBytes: STORED_STEP_SNAPSHOT_LIMITS.jsonValue.maxStringBytes + 1_024,
        maxTotalBytes: STORED_STEP_SNAPSHOT_LIMITS.jsonValue.maxTotalBytes + 1_024,
      },
    };

    expect(() =>
      captureStepSnapshot(
        createRequest(createThreadState()),
        createCaptureMaterial({ parameters: oversizedParameters }),
        runtimeLimits,
      ),
    ).toThrow(
      `model parameters exceeds byte limit ${STORED_STEP_SNAPSHOT_LIMITS.maxParametersBytes}`,
    );
  });

  it("exposes a synchronous material source contract", () => {
    expectTypeOf<ReturnType<StepSnapshotMaterialSource>>().toEqualTypeOf<StepSnapshotMaterial>();
    expectTypeOf<Parameters<StepSnapshotMaterialSource>>().toEqualTypeOf<
      [request: StepSnapshotMaterialSourceRequest]
    >();
  });

  it("wraps material source failures with a stable error", () => {
    const cause = new Error("provider-specific secret");
    const error = new StepSnapshotCaptureError(cause);

    expect(error).toMatchObject({
      name: "StepSnapshotCaptureError",
      message: "StepSnapshot material source failed",
      cause,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DomainRecordError);
  });
});
