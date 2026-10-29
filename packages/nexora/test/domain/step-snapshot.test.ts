import { describe, expect, it } from "vitest";

import { hashCanonicalJson, hashText } from "../../src/domain/canonical-hash.js";
import {
  modelItemId,
  samplingStepId,
  threadId,
  turnId,
  type ThreadState,
} from "../../src/domain/model.js";
import {
  STORED_STEP_SNAPSHOT_LIMITS,
  assertStepSnapshotMatchesThreadState,
  isValidatedStepSnapshot,
  parseStepSnapshot,
  parseStoredStepSnapshot,
  type StepSnapshot,
  type StepSnapshotLimits,
  type ValidatedStepSnapshot,
} from "../../src/domain/step-snapshot.js";

const limits: StepSnapshotLimits = {
  maxTools: 4,
  maxContextItems: 8,
  maxContextFragments: 4,
  maxFragmentBytes: 64,
  maxTotalFragmentBytes: 128,
  maxParametersBytes: 128,
  maxToolSchemaBytes: 256,
  maxTotalToolSchemaBytes: 512,
  maxEstimatedTokens: 1_000,
  jsonValue: {
    maxDepth: 12,
    maxArrayItems: 16,
    maxObjectEntries: 32,
    maxStringBytes: 128,
    maxNodes: 256,
    maxTotalBytes: 4_096,
  },
};

const THREAD_ID = threadId("thread-1");
const TARGET_TURN_ID = turnId("turn-1");

function snapshotFixture(): StepSnapshot {
  const visibleSpecs = [
    {
      name: "read_file",
      description: "Read a file from the in-memory workspace",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  ];
  return {
    id: samplingStepId("step-1"),
    capturedAt: "2026-09-01T00:00:00.000Z",
    model: {
      provider: "scripted",
      model: "scripted-model",
      capabilities: {
        toolCalls: true,
        parallelToolCalls: true,
        reasoningSummaries: true,
        providerOpaqueState: true,
        structuredOutput: false,
      },
      opaqueStateCompatibilityKey: "scripted-model:v1",
      parameters: { temperature: 0 },
      outputSchema: null,
    },
    tools: {
      catalogRevision: "catalog-1",
      visibleSpecsHash: hashCanonicalJson(visibleSpecs),
      entries: [{ name: "read_file", revision: "tool-1" }],
      visibleSpecs,
    },
    environment: {
      cwd: "/workspace",
      workspaceRoots: ["/workspace"],
      platform: "darwin",
      shell: "/bin/zsh",
      gitHead: "abc123",
    },
    context: {
      windowId: "context-1",
      itemIds: [modelItemId("item-1"), modelItemId("steer-1")],
      consumedSteerItemIds: [modelItemId("steer-1")],
      fragments: [
        {
          key: "developer.instructions",
          role: "developer",
          priority: 100,
          content: "Keep changes focused.",
          contentHash: hashText("Keep changes focused."),
        },
      ],
      estimatedTokens: 42,
      compactionCheckpointId: null,
    },
    configRevision: "config-1",
    policyRevision: "policy-1",
  };
}

function snapshotWithContext(
  itemIds: readonly string[],
  consumedSteerItemIds: readonly string[],
): StepSnapshot {
  const snapshot = snapshotFixture();
  return {
    ...snapshot,
    context: {
      ...snapshot.context,
      itemIds: itemIds.map(modelItemId),
      consumedSteerItemIds: consumedSteerItemIds.map(modelItemId),
    },
  };
}

function threadStateFixture(): ThreadState {
  return {
    thread: {
      id: THREAD_ID,
      lifecycle: "active",
      activeTurnId: TARGET_TURN_ID,
      createdAt: "2026-09-01T00:00:00.000Z",
      archivedAt: null,
      configRevision: "config-1",
      lastRecordSequence: 4,
    },
    turns: [
      {
        id: TARGET_TURN_ID,
        threadId: THREAD_ID,
        status: "sampling",
        createdAt: "2026-09-01T00:00:01.000Z",
        updatedAt: "2026-09-01T00:00:04.000Z",
        recoveredFromTurnId: null,
        interruptionReason: null,
        terminalFailure: null,
      },
    ],
    samplingSteps: [],
    modelItems: [
      {
        type: "user_message",
        id: modelItemId("item-1"),
        threadId: THREAD_ID,
        turnId: TARGET_TURN_ID,
        appendedRecordSequence: 2,
        text: "first",
      },
      {
        type: "user_message",
        id: modelItemId("omitted-item"),
        threadId: THREAD_ID,
        turnId: TARGET_TURN_ID,
        appendedRecordSequence: 3,
        text: "omitted",
      },
      {
        type: "user_message",
        id: modelItemId("steer-1"),
        threadId: THREAD_ID,
        turnId: TARGET_TURN_ID,
        appendedRecordSequence: 4,
        text: "steer",
      },
    ],
    agentItems: [],
    pendingSteers: [
      {
        itemId: modelItemId("steer-1"),
        turnId: TARGET_TURN_ID,
        enqueuedRecordSequence: 4,
      },
    ],
    toolExecutions: [],
    artifactReferences: [],
    approvals: [],
    checkpoints: [],
  };
}

describe("StepSnapshot", () => {
  it("creates a branded, detached, and deeply frozen snapshot", () => {
    const input = snapshotFixture();
    expect(isValidatedStepSnapshot(input)).toBe(false);
    const snapshot: ValidatedStepSnapshot = parseStepSnapshot(input, limits);
    (input.model.parameters as { temperature: number }).temperature = 1;
    (input.tools.visibleSpecs[0]!.inputSchema.properties as { path: { type: string } }).path.type =
      "number";
    (input.context.fragments[0] as { content: string }).content = "mutated";

    expect(snapshot.model.parameters).toEqual({ temperature: 0 });
    expect(snapshot.tools.visibleSpecs[0]?.inputSchema).toMatchObject({
      properties: { path: { type: "string" } },
    });
    expect(snapshot.context.fragments[0]?.content).toBe("Keep changes focused.");
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.tools.visibleSpecs[0]?.inputSchema)).toBe(true);
    expect(isValidatedStepSnapshot(snapshot)).toBe(true);

    const decoded = JSON.parse(JSON.stringify(snapshot)) as unknown;
    expect(isValidatedStepSnapshot(decoded)).toBe(false);
    const reparsed = parseStepSnapshot(decoded, limits);
    expect(reparsed).toEqual(snapshot);
    expect(reparsed).not.toBe(snapshot);
    expect(isValidatedStepSnapshot(reparsed)).toBe(true);
  });

  it("uses a finite storage ceiling independent from smaller runtime limits", () => {
    expect(Object.isFrozen(STORED_STEP_SNAPSHOT_LIMITS)).toBe(true);
    expect(STORED_STEP_SNAPSHOT_LIMITS.maxContextItems).toBeGreaterThan(limits.maxContextItems);
    expect(STORED_STEP_SNAPSHOT_LIMITS.maxContextItems).toBeLessThan(Number.MAX_SAFE_INTEGER);

    const runtimeOverflow = snapshotWithContext(
      Array.from({ length: limits.maxContextItems + 1 }, (_, index) => `item-${index}`),
      [],
    );
    expect(() => parseStepSnapshot(runtimeOverflow, limits)).toThrow(
      `context item IDs exceeds limit ${limits.maxContextItems}`,
    );
    expect(parseStoredStepSnapshot(runtimeOverflow).context.itemIds).toHaveLength(
      limits.maxContextItems + 1,
    );

    const storageOverflow = snapshotWithContext(
      Array.from(
        { length: STORED_STEP_SNAPSHOT_LIMITS.maxContextItems + 1 },
        (_, index) => `stored-item-${index}`,
      ),
      [],
    );
    expect(() => parseStoredStepSnapshot(storageOverflow)).toThrow(
      `context item IDs exceeds limit ${STORED_STEP_SNAPSHOT_LIMITS.maxContextItems}`,
    );
  });

  it("accepts an ordered context subsequence and matching pending steer FIFO", () => {
    const snapshot = parseStepSnapshot(snapshotFixture(), limits);
    expect(() =>
      assertStepSnapshotMatchesThreadState(snapshot, threadStateFixture(), TARGET_TURN_ID),
    ).not.toThrow();
  });

  it("rejects unknown, duplicate, and out-of-order historical context identities", () => {
    const unknown = snapshotWithContext(["unknown-item"], []);
    expect(() =>
      assertStepSnapshotMatchesThreadState(
        parseStepSnapshot(unknown, limits),
        threadStateFixture(),
        TARGET_TURN_ID,
      ),
    ).toThrow("StepSnapshot context references unknown ModelItem ID: unknown-item");

    const duplicate = snapshotWithContext(["item-1", "steer-1", "item-1"], ["steer-1"]);
    expect(() =>
      assertStepSnapshotMatchesThreadState(duplicate, threadStateFixture(), TARGET_TURN_ID),
    ).toThrow("StepSnapshot context item IDs must be unique");

    const outOfOrder = snapshotWithContext(["steer-1", "item-1"], ["steer-1"]);
    expect(() =>
      assertStepSnapshotMatchesThreadState(
        parseStepSnapshot(outOfOrder, limits),
        threadStateFixture(),
        TARGET_TURN_ID,
      ),
    ).toThrow("StepSnapshot context item IDs must preserve ThreadState ModelItem order");
  });

  it("rejects pending steer FIFO and target Turn mismatches", () => {
    const snapshot = parseStepSnapshot(snapshotFixture(), limits);
    const pendingMismatch: ThreadState = {
      ...threadStateFixture(),
      pendingSteers: [
        {
          itemId: modelItemId("item-1"),
          turnId: TARGET_TURN_ID,
          enqueuedRecordSequence: 2,
        },
      ],
    };
    expect(() =>
      assertStepSnapshotMatchesThreadState(snapshot, pendingMismatch, TARGET_TURN_ID),
    ).toThrow("StepSnapshot must consume all pending steer input in FIFO order");

    const state = threadStateFixture();
    const targetMismatch: ThreadState = {
      ...state,
      pendingSteers: [
        {
          ...state.pendingSteers[0]!,
          turnId: turnId("turn-2"),
        },
      ],
    };
    expect(() =>
      assertStepSnapshotMatchesThreadState(snapshot, targetMismatch, TARGET_TURN_ID),
    ).toThrow("Pending steer input must belong to the target Turn");
  });

  it("rejects malformed historical consumed steer identities outside context", () => {
    const snapshot = snapshotWithContext(["item-1"], ["steer-1"]);
    expect(() =>
      assertStepSnapshotMatchesThreadState(snapshot, threadStateFixture(), TARGET_TURN_ID),
    ).toThrow("StepSnapshot consumed steer item IDs must be included in context item IDs");
  });

  it("verifies canonical tool spec and fragment content hashes", () => {
    const snapshot = snapshotFixture();
    expect(parseStepSnapshot(snapshot, limits).tools.visibleSpecsHash).toBe(
      hashCanonicalJson(
        snapshot.tools.visibleSpecs as unknown as Parameters<typeof hashCanonicalJson>[0],
      ),
    );

    expect(() =>
      parseStepSnapshot(
        {
          ...snapshot,
          tools: { ...snapshot.tools, visibleSpecsHash: "sha256:wrong" },
        },
        limits,
      ),
    ).toThrow("StepSnapshot.tools.visibleSpecsHash must match canonical content hash");

    expect(() =>
      parseStepSnapshot(
        {
          ...snapshot,
          context: {
            ...snapshot.context,
            fragments: [
              { ...snapshot.context.fragments[0]!, contentHash: "sha256:wrong" },
            ],
          },
        },
        limits,
      ),
    ).toThrow("StepSnapshot.context.fragments.developer.instructions.contentHash must match content hash");
  });

  it("hashes canonical JSON object keys stably while preserving array order", () => {
    expect(hashCanonicalJson({ b: 1, a: ["x", "y"] })).toBe(
      hashCanonicalJson({ a: ["x", "y"], b: 1 }),
    );
    expect(hashCanonicalJson({ a: ["x", "y"] })).not.toBe(
      hashCanonicalJson({ a: ["y", "x"] }),
    );
  });

  it("rejects credential-like model parameters at any JSON depth", () => {
    const direct = snapshotFixture();
    (direct.model.parameters as Record<string, unknown>).apiKey = "secret";
    expect(() => parseStepSnapshot(direct, limits)).toThrow(
      "model.parameters contains forbidden credential field apiKey",
    );

    const prefixed = snapshotFixture();
    (prefixed.model.parameters as Record<string, unknown>).openaiApiKey = "secret";
    expect(() => parseStepSnapshot(prefixed, limits)).toThrow(
      "model.parameters contains forbidden credential field openaiApiKey",
    );

    const oauth = snapshotFixture();
    (oauth.model.parameters as Record<string, unknown>).oauthToken = "secret";
    expect(() => parseStepSnapshot(oauth, limits)).toThrow(
      "model.parameters contains forbidden credential field oauthToken",
    );

    const auth = snapshotFixture();
    (auth.model.parameters as Record<string, unknown>).authToken = "secret";
    expect(() => parseStepSnapshot(auth, limits)).toThrow(
      "model.parameters contains forbidden credential field authToken",
    );

    const outputSchema = snapshotFixture();
    (outputSchema.model.capabilities as { structuredOutput: boolean }).structuredOutput = true;
    (outputSchema.model as { outputSchema: unknown }).outputSchema = {
      examples: [{ authorization: "Bearer secret" }],
    };
    expect(() => parseStepSnapshot(outputSchema, limits)).toThrow(
      "model.outputSchema.examples[0] contains forbidden credential field authorization",
    );

    const toolSchema = snapshotFixture();
    (toolSchema.tools.visibleSpecs[0]!.inputSchema as Record<string, unknown>).default = {
      apiKey: "secret",
    };
    expect(() => parseStepSnapshot(toolSchema, limits)).toThrow(
      "visible tool spec read_file schema.default contains forbidden credential field apiKey",
    );

    const credentialDefault = snapshotFixture();
    (credentialDefault.tools.visibleSpecs[0]!.inputSchema as Record<string, unknown>).properties = {
      apiKey: { type: "string", default: "real-secret" },
    };
    expect(() => parseStepSnapshot(credentialDefault, limits)).toThrow(
      "visible tool spec read_file schema.properties.apiKey declares a forbidden credential property",
    );

    const nestedCredentialDefault = snapshotFixture();
    (nestedCredentialDefault.tools.visibleSpecs[0]!.inputSchema as Record<string, unknown>).properties = {
      apiToken: {
        anyOf: [{ type: "string", default: "real-secret" }],
      },
    };
    expect(() => parseStepSnapshot(nestedCredentialDefault, limits)).toThrow(
      "visible tool spec read_file schema.properties.apiToken declares a forbidden credential property",
    );

    const referencedCredential = snapshotFixture();
    (referencedCredential.tools.visibleSpecs[0]!.inputSchema as Record<string, unknown>).properties = {
      apiToken: { $ref: "#/$defs/credential" },
    };
    expect(() => parseStepSnapshot(referencedCredential, limits)).toThrow(
      "visible tool spec read_file schema.properties.apiToken declares a forbidden credential property",
    );

    const nested = snapshotFixture();
    (nested.model.parameters as Record<string, unknown>).extensions = [
      { authorization: "Bearer secret" },
    ];
    expect(() => parseStepSnapshot(nested, limits)).toThrow(
      "model.parameters.extensions[0] contains forbidden credential field authorization",
    );
  });

  it.each([
    "secret",
    "apiSecret",
    "awsSecretAccessKey",
    "awsAccessKeyId",
    "awsSessionToken",
    "proxyAuthorization",
    "sessionCookie",
    "client_secret",
    "private-key",
    "refreshToken",
    "password",
    "cookie",
  ])("rejects the known credential field %s", (field) => {
    const input = snapshotFixture();
    (input.model.parameters as Record<string, unknown>).nested = [{ [field]: "secret" }];
    expect(() => parseStepSnapshot(input, limits)).toThrow("forbidden credential field");
  });

  it.each(["tokenCount", "secretName", "credentialPolicy", "cookieMode"])(
    "allows non-secret metadata field %s",
    (field) => {
      const input = snapshotFixture();
      (input.model.parameters as Record<string, unknown>)[field] = "metadata";
      expect(parseStepSnapshot(input, limits).model.parameters[field]).toBe("metadata");
    },
  );

  it("rejects credential properties even without schema annotations", () => {
    const input = snapshotFixture();
    (input.tools.visibleSpecs[0]!.inputSchema as Record<string, unknown>).properties = {
      password: { type: "string" },
    };
    expect(() => parseStepSnapshot(input, limits)).toThrow(
      "schema.properties.password declares a forbidden credential property",
    );
  });

  it("enforces bounded context and tool schemas", () => {
    const oversizedFragment = snapshotFixture();
    (oversizedFragment.context.fragments[0] as { content: string }).content = "你".repeat(30);
    expect(() => parseStepSnapshot(oversizedFragment, limits)).toThrow(
      "context fragment developer.instructions exceeds byte limit",
    );

    const mismatchedTools = snapshotFixture();
    (mismatchedTools.tools.visibleSpecs[0] as { name: string }).name = "other";
    expect(() => parseStepSnapshot(mismatchedTools, limits)).toThrow(
      "tool entries and visible specs must use the same order and names",
    );
  });

  it("rejects credential names carried by JSON Schema keywords", () => {
    const required = snapshotFixture();
    (required.tools.visibleSpecs[0]!.inputSchema as Record<string, unknown>).required = ["apiKey"];
    expect(() => parseStepSnapshot(required, limits)).toThrow(
      "schema.required[0] declares a forbidden credential property",
    );

    const dependent = snapshotFixture();
    (dependent.tools.visibleSpecs[0]!.inputSchema as Record<string, unknown>).dependentRequired = {
      user: ["sessionCookie"],
    };
    expect(() => parseStepSnapshot(dependent, limits)).toThrow(
      "schema.dependentRequired.user[0] declares a forbidden credential property",
    );
  });

  it("enforces capability relationships", () => {
    const parallelWithoutTools = snapshotFixture();
    (parallelWithoutTools.model.capabilities as { toolCalls: boolean }).toolCalls = false;
    expect(() => parseStepSnapshot(parallelWithoutTools, limits)).toThrow(
      "parallel tool calls require tool call capability",
    );

    const toolsWithoutCapability = snapshotFixture();
    (toolsWithoutCapability.model.capabilities as { toolCalls: boolean; parallelToolCalls: boolean })
      .toolCalls = false;
    (toolsWithoutCapability.model.capabilities as { parallelToolCalls: boolean }).parallelToolCalls =
      false;
    expect(() => parseStepSnapshot(toolsWithoutCapability, limits)).toThrow(
      "cannot expose tools when model tool calls are disabled",
    );

    const opaqueWithoutKey = snapshotFixture();
    (opaqueWithoutKey.model as { opaqueStateCompatibilityKey: string | null })
      .opaqueStateCompatibilityKey = null;
    expect(() => parseStepSnapshot(opaqueWithoutKey, limits)).toThrow(
      "provider opaque state capability and compatibility key must be enabled together",
    );

    const opaqueWithEmptyKey = snapshotFixture();
    (opaqueWithEmptyKey.model as { opaqueStateCompatibilityKey: string }).opaqueStateCompatibilityKey =
      "";
    expect(() => parseStepSnapshot(opaqueWithEmptyKey, limits)).toThrow(
      "StepSnapshot.model.opaqueStateCompatibilityKey must not be empty",
    );

    const keyWithoutOpaque = snapshotFixture();
    (keyWithoutOpaque.model.capabilities as { providerOpaqueState: boolean }).providerOpaqueState =
      false;
    expect(() => parseStepSnapshot(keyWithoutOpaque, limits)).toThrow(
      "provider opaque state capability and compatibility key must be enabled together",
    );

    const schemaWithoutCapability = snapshotFixture();
    (schemaWithoutCapability.model as { outputSchema: unknown }).outputSchema = { type: "object" };
    expect(() => parseStepSnapshot(schemaWithoutCapability, limits)).toThrow(
      "model output schema requires structured output capability",
    );
  });

  it("rejects unknown fields and invalid runtime union values", () => {
    const extraCapability = snapshotFixture();
    (extraCapability.model.capabilities as unknown as Record<string, unknown>).apiKey = "secret";
    expect(() => parseStepSnapshot(extraCapability, limits)).toThrow(
      "StepSnapshot.model.capabilities contains unknown field apiKey",
    );

    const invalidRole = snapshotFixture();
    (invalidRole.context.fragments[0] as { role: string }).role = "assistant";
    expect(() => parseStepSnapshot(invalidRole, limits)).toThrow(
      "Unsupported context fragment role: assistant",
    );

    const missingContent = snapshotFixture();
    (missingContent.context.fragments[0] as unknown as Record<string, unknown>).content = undefined;
    expect(() => parseStepSnapshot(missingContent, limits)).toThrow("is not a JSON value");
  });

  it("enforces the token estimate and whole-Snapshot JSON budget", () => {
    const tokenOverflow = snapshotFixture();
    (tokenOverflow.context as { estimatedTokens: number }).estimatedTokens = 1_001;
    expect(() => parseStepSnapshot(tokenOverflow, limits)).toThrow(
      "estimatedTokens exceeds limit 1000",
    );

    const oversized = snapshotFixture();
    (oversized.tools.visibleSpecs[0] as { description: string }).description = "x".repeat(200);
    expect(() =>
      parseStepSnapshot(oversized, {
        ...limits,
        jsonValue: { ...limits.jsonValue, maxStringBytes: 256, maxTotalBytes: 128 },
      }),
    ).toThrow("JSON total byte limit");
  });

  it("rejects duplicate and unrelated context identities", () => {
    const duplicateItems = snapshotFixture();
    (duplicateItems.context.itemIds as unknown as string[]).push("item-1");
    expect(() => parseStepSnapshot(duplicateItems, limits)).toThrow("duplicate context item ID");

    const duplicateSteer = snapshotFixture();
    (duplicateSteer.context.consumedSteerItemIds as unknown as string[]).push("steer-1");
    expect(() => parseStepSnapshot(duplicateSteer, limits)).toThrow(
      "duplicate consumed steer item ID",
    );

    const unrelatedSteer = snapshotFixture();
    (unrelatedSteer.context.consumedSteerItemIds as unknown as string[]).push("other");
    expect(() => parseStepSnapshot(unrelatedSteer, limits)).toThrow(
      "consumed steer item IDs must be included in context item IDs",
    );
  });

  it("rejects invalid timestamps", () => {
    const invalidTime = snapshotFixture();
    (invalidTime as { capturedAt: string }).capturedAt = "1";
    expect(() => parseStepSnapshot(invalidTime, limits)).toThrow(
      "capturedAt must be a canonical ISO timestamp",
    );
  });

  it("enforces independent collection and aggregate budgets", () => {
    const tooManyTools = snapshotFixture();
    (tooManyTools.tools.entries as unknown as Array<Record<string, unknown>>).push({
      name: "search_text",
      revision: "tool-2",
    });
    (tooManyTools.tools.visibleSpecs as unknown as Array<Record<string, unknown>>).push({
      name: "search_text",
      description: "Search text",
      inputSchema: { type: "object" },
    });
    expect(() => parseStepSnapshot(tooManyTools, { ...limits, maxTools: 1 })).toThrow(
      "tool entries exceeds limit 1",
    );

    const tooManyItems = snapshotFixture();
    expect(() => parseStepSnapshot(tooManyItems, { ...limits, maxContextItems: 1 })).toThrow(
      "context item IDs exceeds limit 1",
    );

    const parameterOverflow = snapshotFixture();
    expect(() => parseStepSnapshot(parameterOverflow, { ...limits, maxParametersBytes: 1 })).toThrow(
      "model parameters exceeds byte limit 1",
    );

    const schemaOverflow = snapshotFixture();
    expect(() => parseStepSnapshot(schemaOverflow, { ...limits, maxToolSchemaBytes: 1 })).toThrow(
      "exceeds schema byte limit",
    );

    const fragmentAggregateOverflow = snapshotFixture();
    (fragmentAggregateOverflow.context.fragments as unknown as Array<Record<string, unknown>>).push({
      key: "system.instructions",
      role: "system",
      priority: 90,
      content: "Also focused.",
      contentHash: hashText("Also focused."),
    });
    expect(() =>
      parseStepSnapshot(fragmentAggregateOverflow, { ...limits, maxTotalFragmentBytes: 25 }),
    ).toThrow("context fragments exceed total byte limit");
  });
});
