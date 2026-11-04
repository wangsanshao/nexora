import { describe, expect, expectTypeOf, it } from "vitest";

import { hashCanonicalJson } from "../../src/domain/canonical-hash.js";
import { modelItemId, samplingStepId, toolCallId } from "../../src/domain/model.js";
import { parseStepSnapshot, type StepSnapshotLimits } from "../../src/domain/step-snapshot.js";
import {
  ModelProviderError,
  createModelRequest,
  parseResolvedModel,
  type ModelInputItem,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ResolvedModel,
} from "../../src/ports/model-provider.js";
import { ScriptedModelProvider } from "../fakes/scripted-model-provider.js";

const resolvedModel: ResolvedModel = {
  provider: "scripted",
  model: "scripted-model",
  capabilities: {
    toolCalls: true,
    parallelToolCalls: true,
    reasoningSummaries: true,
    providerOpaqueState: true,
    structuredOutput: false,
    imageInput: false,
  },
  opaqueStateCompatibilityKey: "scripted-model:v1",
};

const snapshotLimits: StepSnapshotLimits = {
  maxTools: 2,
  maxContextItems: 4,
  maxContextFragments: 2,
  maxFragmentBytes: 64,
  maxTotalFragmentBytes: 128,
  maxParametersBytes: 128,
  maxToolSchemaBytes: 256,
  maxTotalToolSchemaBytes: 512,
  maxEstimatedTokens: 1_000,
  jsonValue: {
    maxDepth: 8,
    maxArrayItems: 16,
    maxObjectEntries: 32,
    maxStringBytes: 128,
    maxNodes: 256,
    maxTotalBytes: 4_096,
  },
};

function requestFixture(
  input: readonly ModelInputItem[] = [
    {
      type: "user_message",
      itemId: modelItemId("user-item"),
      text: "Fix the login bug",
    },
  ],
): ModelRequest {
  const stepId = samplingStepId("step-1");
  const visibleSpecs = [
    {
      name: "read_file",
      description: "Read a file",
      inputSchema: { type: "object" },
    },
  ];
  return {
    snapshot: parseStepSnapshot(
      {
        id: stepId,
        capturedAt: "2026-09-01T00:00:00.000Z",
        model: {
          provider: resolvedModel.provider,
          model: resolvedModel.model,
          capabilities: resolvedModel.capabilities,
          opaqueStateCompatibilityKey: resolvedModel.opaqueStateCompatibilityKey,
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
          gitHead: null,
        },
        context: {
          windowId: "context-1",
          itemIds: input.map(({ itemId }) => itemId),
          consumedSteerItemIds: [],
          fragments: [],
          estimatedTokens: 10,
          compactionCheckpointId: null,
        },
        configRevision: "config-1",
        policyRevision: "policy-1",
      },
      snapshotLimits,
    ),
    input,
    limits: {
      maxInputItems: 16,
      maxImages: 4,
      maxImageBytes: 524_288,
      maxTotalImageBytes: 1_048_576,
      maxEncodedImageBytes: 1_398_112,
      maxInputBytes: 8_192,
      inputJson: {
        maxDepth: 8,
        maxArrayItems: 32,
        maxObjectEntries: 32,
        maxStringBytes: 2_048,
        maxNodes: 256,
        maxTotalBytes: 4_096,
      },
      outputJson: {
        maxDepth: 6,
        maxArrayItems: 16,
        maxObjectEntries: 16,
        maxStringBytes: 512,
        maxNodes: 128,
        maxTotalBytes: 2_048,
      },
      maxEvents: 100,
      maxEventBytes: 1024,
      maxResponseBytes: 4096,
      maxTextBytes: 2048,
      maxReasoningSummaryBytes: 1024,
      maxToolCalls: 8,
      maxToolArgumentsBytes: 1024,
      maxOpaqueStateItems: 4,
      maxOpaqueStateBytes: 1024,
      maxTotalOpaqueStateBytes: 2048,
    },
  };
}

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const collected: ModelStreamEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("ModelProvider contract", () => {
  it("requires explicit image capability on runtime resolved models while preserving legacy snapshot keys", () => {
    const capabilities = { ...resolvedModel.capabilities };
    Reflect.deleteProperty(capabilities, "imageInput");
    expect(() => parseResolvedModel({ ...resolvedModel, capabilities })).toThrow("missing field imageInput");
    expect(() => parseResolvedModel({ ...resolvedModel, capabilities: { ...capabilities, imageInput: "true" } })).toThrow("must be a boolean");
    const source = requestFixture().snapshot;
    const legacy = parseStepSnapshot({ ...source, model: { ...source.model, capabilities } }, snapshotLimits);
    expect(legacy.model.capabilities.imageInput === true).toBe(false);
    expect(Object.keys(legacy.model.capabilities)).toEqual(Object.keys(capabilities));
    expect(JSON.stringify(legacy.model.capabilities)).toBe(JSON.stringify(capabilities));
  });

  it("owns inline images with a separate encoded budget and bounded generic metadata", () => {
    const image = { mediaType: "image/png" as const, width: 1, height: 1, detail: "low" as const, sizeBytes: 1000, base64: Buffer.alloc(1000).toString("base64") };
    const source = requestFixture([{ type: "user_message", itemId: modelItemId("user-item"), text: "", images: [image] }]);
    const snapshot = parseStepSnapshot({ ...source.snapshot, model: { ...source.snapshot.model, capabilities: { ...source.snapshot.model.capabilities, imageInput: true } } }, snapshotLimits);
    const request = createModelRequest({ ...source, snapshot, limits: { ...source.limits, maxInputBytes: 200, inputJson: { ...source.limits.inputJson, maxTotalBytes: 200 } } });
    expect(request.input[0]).toEqual(source.input[0]);
    expect(request.input[0]).not.toBe(source.input[0]);
    expect(Object.isFrozen((request.input[0] as Extract<ModelInputItem, { type: "user_message" }>).images?.[0])).toBe(true);
    expect(() => createModelRequest({ ...source, snapshot })).not.toThrow();
    expect(() => createModelRequest({ ...source, snapshot, limits: { ...source.limits, maxEncodedImageBytes: image.base64.length - 1 } })).toThrow(/encoded/);
    expect(() => createModelRequest({ ...source, snapshot, limits: { ...source.limits, inputJson: { ...source.limits.inputJson, maxNodes: 8 } } })).toThrow(/node/);
  });

  it.each(["AA", "AB==", "AA=", "AA==\n", "_A==", "AA==="])("rejects noncanonical inline image encoding %s", (base64) => {
    const source = requestFixture();
    const snapshot = parseStepSnapshot({ ...source.snapshot, model: { ...source.snapshot.model, capabilities: { ...source.snapshot.model.capabilities, imageInput: true } } }, snapshotLimits);
    expect(() => createModelRequest({ ...source, snapshot, input: [{ ...source.input[0], images: [{ mediaType: "image/png", width: 1, height: 1, detail: "low", sizeBytes: 1, base64 }] }] })).toThrow(/base64/);
  });

  it("checks image capability, totals, content type, detail and dimensions", () => {
    const image = { mediaType: "image/png", width: 1, height: 1, detail: "low", sizeBytes: 1, base64: "AA==" };
    const source = requestFixture();
    const snapshot = parseStepSnapshot({ ...source.snapshot, model: { ...source.snapshot.model, capabilities: { ...source.snapshot.model.capabilities, imageInput: true } } }, snapshotLimits);
    const input = [{ ...source.input[0], images: [image, image] }];
    expect(() => createModelRequest({ ...source, input })).toThrow(/capability/);
    expect(() => createModelRequest({ ...source, snapshot, input, limits: { ...source.limits, maxTotalImageBytes: 1 } })).toThrow(/aggregate/);
    expect(() => createModelRequest({ ...source, snapshot, input, limits: { ...source.limits, maxImages: 1 } })).toThrow(/count/);
    for (const invalid of [{ ...image, mediaType: "image/gif" }, { ...image, detail: "high" }, { ...image, width: 8193 }, { ...image, image_url: "https://example.invalid/image.png" }]) {
      expect(() => createModelRequest({ ...source, snapshot, input: [{ ...source.input[0], images: [invalid] }] })).toThrow();
    }
  });

  it("rejects resolved models with unusable opaque compatibility", () => {
    expect(() =>
      parseResolvedModel({ ...resolvedModel, opaqueStateCompatibilityKey: "" }),
    ).toThrow("ResolvedModel.opaqueStateCompatibilityKey must not be empty");
  });

  it("implements the Provider-neutral interface and records detached requests", async () => {
    expectTypeOf<ScriptedModelProvider>().toMatchTypeOf<ModelProvider>();
    const expectedEvents: ModelStreamEvent[] = [
      { type: "response.started", responseId: "response-1", requestId: "request-1" },
      { type: "output_text.delta", providerItemId: "assistant-1", delta: "Fixed" },
      { type: "output_text.done", providerItemId: "assistant-1", text: "Fixed" },
      { type: "response.completed", responseId: "response-1" },
    ];
    const provider = new ScriptedModelProvider(resolvedModel, [
      { actions: expectedEvents.map((event) => ({ type: "event" as const, event })) },
    ]);
    const request = requestFixture();

    const events = await collect(provider.sample(request, new AbortController().signal));
    (request.input[0] as { text: string }).text = "mutated";

    expect(events).toEqual(expectedEvents);
    expect(provider.requests()[0]?.input[0]).toEqual({
      type: "user_message",
      itemId: modelItemId("user-item"),
      text: "Fix the login bug",
    });
    expect(provider.remainingScenarioCount()).toBe(0);
    expect(await provider.resolveModel("scripted-model")).toEqual(resolvedModel);
  });

  it("binds request input exactly to the StepSnapshot context", () => {
    const request = requestFixture();
    const mismatched: ModelRequest = {
      ...request,
      input: [
        {
          type: "user_message",
          itemId: modelItemId("different-item"),
          text: "Different input",
        },
      ],
    };

    expect(() => createModelRequest(mismatched)).toThrow(
      "ModelRequest input must exactly match StepSnapshot context item IDs",
    );
  });

  it("rejects frozen objects that did not pass the StepSnapshot factory", () => {
    const request = requestFixture();
    const forged = Object.freeze({
      id: samplingStepId("step-1"),
      model: request.snapshot.model,
      context: request.snapshot.context,
    });

    expect(() => createModelRequest({ ...request, snapshot: forged })).toThrow(
      "ModelRequest snapshot must be created by parseStepSnapshot",
    );
  });

  it("requires strict output JSON limits", () => {
    const request = requestFixture();
    const missingOutputJson = { ...request.limits };
    Reflect.deleteProperty(missingOutputJson, "outputJson");

    expect(() => createModelRequest({ ...request, limits: missingOutputJson })).toThrow(
      "ModelRequest.limits is missing field outputJson",
    );
    expect(() =>
      createModelRequest({
        ...request,
        limits: {
          ...request.limits,
          outputJson: { ...request.limits.outputJson, unexpected: 1 },
        },
      }),
    ).toThrow("ModelRequest.limits.outputJson contains unknown field unexpected");
  });

  it.each([
    ["maxDepth", 0],
    ["maxArrayItems", 1.5],
    ["maxNodes", Number.MAX_SAFE_INTEGER + 1],
  ] as const)("rejects invalid output JSON %s limits", (field, value) => {
    const request = requestFixture();

    expect(() =>
      createModelRequest({
        ...request,
        limits: {
          ...request.limits,
          outputJson: { ...request.limits.outputJson, [field]: value },
        },
      }),
    ).toThrow(`ModelRequest.limits.outputJson.${field} must be a positive safe integer`);
  });

  it("owns and freezes request limits recursively", () => {
    const source = requestFixture();
    const request = createModelRequest(source);

    expect(request.limits).not.toBe(source.limits);
    expect(request.limits.inputJson).not.toBe(source.limits.inputJson);
    expect(request.limits.outputJson).not.toBe(source.limits.outputJson);
    expect(Object.isFrozen(request.limits)).toBe(true);
    expect(Object.isFrozen(request.limits.inputJson)).toBe(true);
    expect(Object.isFrozen(request.limits.outputJson)).toBe(true);
    expect(createModelRequest(request)).toBe(request);
    expect(createModelRequest(Object.freeze({ ...source }))).not.toBe(source);
  });

  it("rejects malformed input variants and sparse request arrays", () => {
    const request = requestFixture();
    expect(() =>
      createModelRequest({
        ...request,
        input: [{ type: "not_a_real_variant", itemId: "user-item" }],
      }),
    ).toThrow("Unsupported ModelRequest input type: not_a_real_variant");
    expect(() => createModelRequest({ ...request, input: new Array(1) })).toThrow(
      "ModelRequest.input[0] must not be a sparse array slot",
    );
  });

  it("rejects incompatible or oversized opaque continuation state", () => {
    const incompatible: ModelInputItem[] = [
      {
        type: "provider_opaque_state",
        itemId: modelItemId("opaque-item"),
        providerItemId: "provider-opaque-1",
        provider: "another-provider",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload: { encrypted: "fixture" },
      },
    ];
    expect(() => createModelRequest(requestFixture(incompatible))).toThrow(
      "Provider opaque state is incompatible with the StepSnapshot model",
    );

    const oversized: ModelInputItem[] = [
      {
        type: "provider_opaque_state",
        itemId: modelItemId("opaque-item"),
        providerItemId: "provider-opaque-1",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload: { encrypted: "x".repeat(64) },
      },
    ];
    const request = requestFixture(oversized);
    expect(() =>
      createModelRequest({
        ...request,
        limits: { ...request.limits, maxOpaqueStateBytes: 16 },
      }),
    ).toThrow("opaque state exceeds byte limit 16");
  });

  it("stops expanding input as soon as the global request byte budget is exhausted", () => {
    let payload: unknown = "x";
    for (let depth = 0; depth < 10; depth += 1) {
      payload = [payload, payload];
    }
    const input: ModelInputItem[] = [
      {
        type: "provider_opaque_state",
        itemId: modelItemId("opaque-item"),
        providerItemId: "provider-opaque-1",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload: payload as never,
      },
    ];
    const request = requestFixture(input);

    expect(() =>
      createModelRequest({
        ...request,
        limits: {
          ...request.limits,
          maxInputBytes: 128,
          maxOpaqueStateBytes: 4_096,
        },
      }),
    ).toThrow(/JSON total byte limit|ModelRequest input exceeds byte limit/);
  });

  it("represents tool output and opaque continuation in a second sampling request", () => {
    const callId = toolCallId("call-1");
    const input: ModelInputItem[] = [
      { type: "user_message", itemId: modelItemId("user-item"), text: "Read package.json" },
      {
        type: "tool_call",
        itemId: modelItemId("tool-call-item"),
        callId,
        callIndex: 0,
        name: "read_file",
        argumentsJson: '{"path":"package.json"}',
      },
      {
        type: "tool_output",
        itemId: modelItemId("tool-output-item"),
        callId,
        status: "ok",
        output: { content: "{}" },
      },
      {
        type: "provider_opaque_state",
        itemId: modelItemId("opaque-item"),
        providerItemId: "provider-opaque-1",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload: { encrypted: "fixture" },
      },
    ];

    expect(createModelRequest(requestFixture(input)).input).toEqual(input);
  });

  it("enforces tool argument bytes using UTF-8", () => {
    const request = requestFixture([
      {
        type: "tool_call",
        itemId: modelItemId("tool-call-item"),
        callId: toolCallId("call-1"),
        callIndex: 0,
        name: "read_file",
        argumentsJson: "你好",
      },
    ]);

    expect(
      createModelRequest({ ...request, limits: { ...request.limits, maxToolArgumentsBytes: 6 } })
        .input[0],
    ).toMatchObject({ argumentsJson: "你好" });
    expect(() =>
      createModelRequest({ ...request, limits: { ...request.limits, maxToolArgumentsBytes: 5 } }),
    ).toThrow("tool arguments exceed byte limit 5");
  });

  it("counts the complete opaque envelope against its byte budget", () => {
    const input: ModelInputItem[] = [
      {
        type: "provider_opaque_state",
        itemId: modelItemId("opaque-item"),
        providerItemId: "provider-item-with-long-identity",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload: {},
      },
    ];
    const request = requestFixture(input);

    expect(() =>
      createModelRequest({ ...request, limits: { ...request.limits, maxOpaqueStateBytes: 64 } }),
    ).toThrow("opaque state exceeds byte limit 64");
  });

  it("enforces opaque state item and aggregate budgets", () => {
    const opaqueItem = (itemId: string, providerItemId: string): ModelInputItem => ({
      type: "provider_opaque_state",
      itemId: modelItemId(itemId),
      providerItemId,
      provider: "scripted",
      compatibilityKey: "scripted-model:v1",
      payloadVersion: 1,
      payload: { encrypted: "fixture" },
    });
    const request = requestFixture([
      opaqueItem("opaque-1", "provider-1"),
      opaqueItem("opaque-2", "provider-2"),
    ]);

    expect(() =>
      createModelRequest({ ...request, limits: { ...request.limits, maxOpaqueStateItems: 1 } }),
    ).toThrow("opaque state exceeds item limit 1");
    expect(() =>
      createModelRequest({
        ...request,
        limits: { ...request.limits, maxTotalOpaqueStateBytes: 30 },
      }),
    ).toThrow("opaque state exceeds total byte limit 30");
  });

  it.each(["cancelled", "denied", "error", "ok", "uncertain", "unknown_tool"] as const)(
    "accepts the %s tool output status",
    (status) => {
      const input: ModelInputItem[] = [
        {
          type: "tool_output",
          itemId: modelItemId("tool-output-item"),
          callId: toolCallId("call-1"),
          status,
          output: null,
        },
      ];
      expect(createModelRequest(requestFixture(input)).input).toEqual(input);
    },
  );

  it("owns and freezes Provider failures", () => {
    const failure = { kind: "http" as const, status: 429, retryable: true, requestId: "request-1" };
    const error = new ModelProviderError("rate limited", failure);
    failure.status = 500;

    expect(error.failure).toEqual({
      kind: "http",
      status: 429,
      retryable: true,
      requestId: "request-1",
    });
    expect(Object.isFrozen(error.failure)).toBe(true);
  });

  it("can express a partial stream without inventing a completed event", async () => {
    const provider = new ScriptedModelProvider(resolvedModel, [
      {
        actions: [
          {
            type: "event",
            event: { type: "response.started", responseId: "response-1", requestId: null },
          },
          {
            type: "event",
            event: {
              type: "tool_call.arguments_delta",
              providerItemId: "call-item-1",
              delta: '{"path":',
            },
          },
        ],
      },
    ]);

    expect(await collect(provider.sample(requestFixture(), new AbortController().signal))).toEqual([
      { type: "response.started", responseId: "response-1", requestId: null },
      {
        type: "tool_call.arguments_delta",
        providerItemId: "call-item-1",
        delta: '{"path":',
      },
    ]);
  });

  it("propagates AbortSignal while a scripted response is waiting", async () => {
    const gate = deferred();
    const provider = new ScriptedModelProvider(resolvedModel, [
      { actions: [{ type: "wait", until: gate.promise }] },
    ]);
    const controller = new AbortController();
    const reading = collect(provider.sample(requestFixture(), controller.signal));
    const reason = new Error("interrupt");

    controller.abort(reason);

    await expect(reading).rejects.toBe(reason);
    gate.resolve();
  });

  it("exposes stable Provider-neutral failures", async () => {
    const provider = new ScriptedModelProvider(resolvedModel, [
      {
        actions: [
          {
            type: "fail",
            message: "rate limited",
            failure: { kind: "http", status: 429, retryable: true, requestId: "request-1" },
          },
        ],
      },
    ]);

    const error = await collect(provider.sample(requestFixture(), new AbortController().signal)).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure).toEqual({
      kind: "http",
      status: 429,
      retryable: true,
      requestId: "request-1",
    });
  });
});
