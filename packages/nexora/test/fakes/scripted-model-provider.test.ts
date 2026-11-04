import { describe, expect, it } from "vitest";

import { hashCanonicalJson } from "../../src/domain/canonical-hash.js";
import { modelItemId, samplingStepId } from "../../src/domain/model.js";
import { parseStepSnapshot } from "../../src/domain/step-snapshot.js";
import {
  ModelProviderError,
  createModelRequest,
  type ModelRequest,
  type ModelStreamEvent,
  type ResolvedModel,
} from "../../src/ports/model-provider.js";
import { ScriptedModelProvider } from "./scripted-model-provider.js";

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

function requestFixture(model: ResolvedModel = resolvedModel): ModelRequest {
  const input = [
    { type: "user_message" as const, itemId: modelItemId("user-item"), text: "你好" },
  ];
  const visibleSpecs = [
    { name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
  ];
  return {
    snapshot: parseStepSnapshot(
      {
        id: samplingStepId("step-1"),
        capturedAt: "2026-09-01T00:00:00.000Z",
        model: {
          ...model,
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
      {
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
      },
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
  const result: ModelStreamEvent[] = [];
  for await (const event of events) {
    result.push(event);
  }
  return result;
}

describe("ScriptedModelProvider", () => {
  it("owns scripted events and resolved model values", async () => {
    const event: ModelStreamEvent = {
      type: "output_text.done",
      providerItemId: "assistant-1",
      text: "before",
    };
    const model = structuredClone(resolvedModel) as ResolvedModel;
    const scenarios = [{ actions: [{ type: "event" as const, event }] }];
    const provider = new ScriptedModelProvider(model, scenarios);
    (event as { text: string }).text = "after";
    (model as { model: string }).model = "changed";
    scenarios.length = 0;

    expect(await collect(provider.sample(requestFixture(), new AbortController().signal))).toEqual([
      { type: "output_text.done", providerItemId: "assistant-1", text: "before" },
    ]);
    expect(await provider.resolveModel("scripted-model")).toEqual(resolvedModel);
  });

  it("rejects requests for a different resolved model before consuming a scenario", async () => {
    const provider = new ScriptedModelProvider(resolvedModel, [{ actions: [] }]);
    const request = requestFixture({ ...resolvedModel, model: "other-model" });
    const error = await collect(provider.sample(request, new AbortController().signal)).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ModelProviderError);
    expect((error as ModelProviderError).failure).toMatchObject({
      kind: "protocol",
      code: "model_mismatch",
    });
    expect(provider.remainingScenarioCount()).toBe(1);
  });

  it("keeps recorded requests runtime-valid and returns an immutable request list", async () => {
    const provider = new ScriptedModelProvider(resolvedModel, [{ actions: [] }]);
    await collect(provider.sample(requestFixture(), new AbortController().signal));

    const requests = provider.requests();
    expect(createModelRequest(requests[0]!)).toEqual(requests[0]);
    expect(Object.isFrozen(requests)).toBe(true);
  });

  it("uses serialized UTF-8 bytes as its explicit estimate heuristic", async () => {
    const provider = new ScriptedModelProvider(resolvedModel, []);
    const items = requestFixture().input;

    expect(await provider.estimateTokens(items)).toBe(
      new TextEncoder().encode(JSON.stringify(items)).byteLength,
    );
  });
});
