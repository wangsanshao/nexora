import { expect } from "vitest";

import {
  collectCompletedModelResponse,
  type ModelResponseDelta,
} from "../../../src/application/agent/model-response-collector.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import { modelItemId } from "../../../src/domain/model.js";
import { parseStepSnapshot } from "../../../src/domain/step-snapshot.js";
import {
  ModelProviderError,
  createModelRequest,
  type ModelInputItem,
  type ModelProvider,
  type ModelProviderFailure,
  type ModelRequest,
  type ModelRequestLimits,
  type ModelStreamEvent,
  type ResolvedModel,
} from "../../../src/ports/model-provider.js";
import {
  createStepSnapshotInput,
  TEST_STEP_SNAPSHOT_LIMITS,
} from "../../fixtures/step-snapshot-fixture.js";

const defaultLimits: ModelRequestLimits = {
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
  maxEventBytes: 2_048,
  maxResponseBytes: 16_384,
  maxTextBytes: 2_048,
  maxReasoningSummaryBytes: 1_024,
  maxToolCalls: 8,
  maxToolArgumentsBytes: 1_024,
  maxOpaqueStateItems: 4,
  maxOpaqueStateBytes: 2_048,
  maxTotalOpaqueStateBytes: 4_096,
};

export const started = {
  type: "response.started",
  responseId: "response-1",
  requestId: "request-1",
} as const;
export const completed = { type: "response.completed", responseId: "response-1" } as const;

interface RequestOptions {
  readonly capabilities?: Partial<ModelRequest["snapshot"]["model"]["capabilities"]>;
  readonly limits?: Partial<ModelRequestLimits>;
  readonly outputJson?: Partial<ModelRequestLimits["outputJson"]>;
  /** Overrides the single user message; the snapshot window follows it. */
  readonly input?: readonly ModelInputItem[];
}

export function requestFixture(options: RequestOptions = {}): ModelRequest {
  const input = options.input ?? [{ type: "user_message" as const, itemId: modelItemId("user-1"), text: "Fix it" }];
  const source = createStepSnapshotInput({ itemIds: input.map(({ itemId }) => itemId) });
  const capabilities = {
    toolCalls: true,
    parallelToolCalls: true,
    reasoningSummaries: true,
    providerOpaqueState: true,
    structuredOutput: false,
      imageInput: false,
    ...options.capabilities,
  };
  const snapshot = parseStepSnapshot(
    {
      ...source,
      model: {
        ...source.model,
        capabilities,
        opaqueStateCompatibilityKey: capabilities.providerOpaqueState ? "scripted-model:v1" : null,
      },
      tools: capabilities.toolCalls
        ? source.tools
        : { ...source.tools, visibleSpecsHash: hashCanonicalJson([]), entries: [], visibleSpecs: [] },
    },
    TEST_STEP_SNAPSHOT_LIMITS,
  );
  return createModelRequest({
    snapshot,
    input,
    limits: {
      ...defaultLimits,
      ...options.limits,
      outputJson: { ...defaultLimits.outputJson, ...options.outputJson },
    },
  });
}

export function providerFromValues(
  values: readonly unknown[],
  hooks: { sample?: (request: ModelRequest) => void } = {},
): ModelProvider {
  return {
    id: "scripted",
    async resolveModel(): Promise<ResolvedModel> {
      return resolvedModel();
    },
    sample(request): AsyncIterable<ModelStreamEvent> {
      hooks.sample?.(request);
      return {
        async *[Symbol.asyncIterator]() {
          for (const value of values) {
            yield value as ModelStreamEvent;
          }
        },
      };
    },
  };
}

export function providerFromIterator(
  createIterator: (signal: AbortSignal) => AsyncIterator<unknown>,
): ModelProvider {
  return {
    id: "scripted",
    async resolveModel(): Promise<ResolvedModel> {
      return resolvedModel();
    },
    sample(_request, signal): AsyncIterable<ModelStreamEvent> {
      return {
        [Symbol.asyncIterator]() {
          return createIterator(signal) as AsyncIterator<ModelStreamEvent>;
        },
      };
    },
  };
}

export function resolvedModel(): ResolvedModel {
  return {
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
}

export async function collect(
  values: readonly unknown[],
  request = requestFixture(),
  onDelta?: (delta: ModelResponseDelta) => void | Promise<void>,
) {
  return collectCompletedModelResponse({
    provider: providerFromValues(values),
    request,
    signal: new AbortController().signal,
    ...(onDelta ? { onDelta } : {}),
  });
}

async function failureOf(promise: Promise<unknown>): Promise<ModelProviderError> {
  const error = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ModelProviderError);
  return error as ModelProviderError;
}

export async function expectFailure(
  promise: Promise<unknown>,
  failure: ModelProviderFailure,
): Promise<ModelProviderError> {
  const error = await failureOf(promise);
  expect(error.failure).toEqual(failure);
  expect(Object.isFrozen(error.failure)).toBe(true);
  return error;
}

export function eventBytes(event: unknown): number {
  return new TextEncoder().encode(JSON.stringify(event)).byteLength;
}

export function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
