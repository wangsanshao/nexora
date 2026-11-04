import { describe, expect, it } from "vitest";

import {
  collectModelResponseWithRetry,
  defaultModelRetryPolicy,
  sleepWithSignal,
} from "../../../src/application/agent/model-request-retry.js";
import {
  ModelProviderError,
  type ModelProvider,
  type ModelProviderFailure,
  type ModelRequest,
  type ModelStreamEvent,
  type ResolvedModel,
} from "../../../src/ports/model-provider.js";
import { requestFixture } from "./model-response-collector-fixture.js";

const resolved: ResolvedModel = {
  provider: "scripted",
  model: "retry-test",
  capabilities: {
    toolCalls: false,
    parallelToolCalls: false,
    reasoningSummaries: false,
    providerOpaqueState: false,
    structuredOutput: false,
    imageInput: false,
  },
  opaqueStateCompatibilityKey: null,
};

type Outcome =
  | { readonly kind: "fail"; readonly failure: ModelProviderFailure; readonly after?: readonly ModelStreamEvent[] }
  | { readonly kind: "succeed"; readonly text?: string };

function completeResponse(text: string): readonly ModelStreamEvent[] {
  return [
    { type: "response.started", responseId: "resp-1", requestId: "req-1" },
    { type: "output_text.done", providerItemId: "text-1", text },
    { type: "response.completed", responseId: "resp-1" },
  ];
}

function scriptedProvider(outcomes: readonly Outcome[]): ModelProvider & { readonly attempts: number } {
  const provider = {
    attempts: 0,
    id: "scripted",
    async resolveModel() {
      return resolved;
    },
    sample(): AsyncIterable<ModelStreamEvent> {
      const outcome = outcomes[provider.attempts] ?? {
        kind: "fail" as const,
        failure: { kind: "transport" as const, retryable: false },
      };
      provider.attempts += 1;
      return {
        async *[Symbol.asyncIterator]() {
          if (outcome.kind === "succeed") {
            for (const event of completeResponse(outcome.text ?? "ok")) yield event;
            return;
          }
          for (const event of outcome.after ?? []) yield event;
          throw new ModelProviderError("provider failed", outcome.failure);
        },
      };
    },
  };
  return provider as ModelProvider & { readonly attempts: number };
}

function run(
  provider: ModelProvider,
  options: {
    policy?: Parameters<typeof collectModelResponseWithRetry>[0]["policy"];
    delays?: number[];
    random?: () => number;
    signal?: AbortSignal;
    onRetry?: Parameters<typeof collectModelResponseWithRetry>[0]["onRetry"];
  } = {},
): Promise<unknown> {
  const request: ModelRequest = requestFixture();
  return collectModelResponseWithRetry({
    provider,
    request,
    signal: options.signal ?? new AbortController().signal,
    ...(options.policy ? { policy: options.policy } : {}),
    ...(options.random ? { random: options.random } : {}),
    ...(options.onRetry ? { onRetry: options.onRetry } : {}),
    sleep: async (ms) => {
      options.delays?.push(ms);
    },
  });
}

describe("collectModelResponseWithRetry", () => {
  it("retries a rate limit before any content and returns the second answer", async () => {
    const provider = scriptedProvider([
      { kind: "fail", failure: { kind: "http", status: 429, retryable: true, requestId: "req-1", retryAfterMs: 1_000 } },
      { kind: "succeed", text: "recovered" },
    ]);
    const delays: number[] = [];

    const response = (await run(provider, { delays })) as { textItems: Array<{ text: string }> };

    expect(response.textItems.map((item) => item.text)).toEqual(["recovered"]);
    expect(provider.attempts).toBe(2);
    expect(delays).toEqual([1_000]);
  });

  it("reports each retry and keeps working when the observer throws", async () => {
    const provider = scriptedProvider([
      { kind: "fail", failure: { kind: "http", status: 429, retryable: true, requestId: "req-1", retryAfterMs: 1_000 } },
      { kind: "succeed", text: "recovered" },
    ]);
    const observations: Array<Record<string, unknown>> = [];

    const response = (await run(provider, {
      onRetry: (observation) => {
        observations.push(observation as unknown as Record<string, unknown>);
        throw new Error("observer exploded");
      },
    })) as { textItems: Array<{ text: string }> };

    expect(response.textItems.map((item) => item.text)).toEqual(["recovered"]);
    expect(observations).toEqual([{ attempt: 1, delayMs: 1_000, kind: "http", code: null }]);
  });

  it("falls back to exponential backoff with downward-only jitter", async () => {
    const first = scriptedProvider([
      { kind: "fail", failure: { kind: "timeout", requestId: null } },
      { kind: "fail", failure: { kind: "transport", retryable: true } },
      { kind: "succeed" },
    ]);
    const delays: number[] = [];

    await run(first, {
      delays,
      policy: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000, jitterRatio: 0.2 },
      random: () => 0.5,
    });

    expect(delays).toEqual([90, 180]);
  });

  it("caps the backoff at the configured maximum", async () => {
    const provider = scriptedProvider([
      { kind: "fail", failure: { kind: "transport", retryable: true } },
      { kind: "fail", failure: { kind: "transport", retryable: true } },
      { kind: "succeed" },
    ]);
    const delays: number[] = [];

    await run(provider, {
      delays,
      policy: { maxAttempts: 3, baseDelayMs: 900, maxDelayMs: 1_000, jitterRatio: 0 },
    });

    expect(delays).toEqual([900, 1_000]);
  });

  it("does not retry when the server asks for longer than the policy allows", async () => {
    const provider = scriptedProvider([
      { kind: "fail", failure: { kind: "http", status: 429, retryable: true, requestId: null, retryAfterMs: 60_000 } },
      { kind: "succeed" },
    ]);

    await expect(run(provider, { policy: { maxDelayMs: 1_000 } })).rejects.toBeInstanceOf(ModelProviderError);
    expect(provider.attempts).toBe(1);
  });

  it("refuses to retry after a content-bearing event", async () => {
    const provider = scriptedProvider([
      {
        kind: "fail",
        failure: { kind: "http", status: 500, retryable: true, requestId: "req-1" },
        after: [
          { type: "response.started", responseId: "resp-1", requestId: "req-1" },
          { type: "output_text.delta", providerItemId: "text-1", delta: "partial" },
        ],
      },
      { kind: "succeed" },
    ]);

    await expect(run(provider)).rejects.toBeInstanceOf(ModelProviderError);
    expect(provider.attempts).toBe(1);
  });

  it("still retries when only the response start was emitted", async () => {
    const provider = scriptedProvider([
      {
        kind: "fail",
        failure: { kind: "transport", retryable: true },
        after: [{ type: "response.started", responseId: "resp-1", requestId: "req-1" }],
      },
      { kind: "succeed", text: "second" },
    ]);

    await expect(run(provider)).resolves.toMatchObject({ textItems: [{ text: "second" }] });
    expect(provider.attempts).toBe(2);
  });

  it.each([
    ["non-retryable http", { kind: "http", status: 400, retryable: false, requestId: null } as ModelProviderFailure],
    ["aborted", { kind: "aborted" } as ModelProviderFailure],
    ["protocol", { kind: "protocol", code: "invalid_openai_event", requestId: null } as ModelProviderFailure],
    ["output validation", { kind: "output_validation", code: "invalid_usage", requestId: null } as ModelProviderFailure],
    ["incomplete", { kind: "incomplete", reason: "max_output_tokens", requestId: null } as ModelProviderFailure],
    ["unexpected eof", { kind: "unexpected_eof", emittedItems: false, requestId: null } as ModelProviderFailure],
    ["stream failure", { kind: "stream_failed", providerCode: "server_error", requestId: null } as ModelProviderFailure],
  ])("never retries %s", async (_name, failure) => {
    const provider = scriptedProvider([{ kind: "fail", failure }, { kind: "succeed" }]);

    await expect(run(provider)).rejects.toBeInstanceOf(ModelProviderError);
    expect(provider.attempts).toBe(1);
  });

  it("stops at the attempt budget", async () => {
    const provider = scriptedProvider([
      { kind: "fail", failure: { kind: "transport", retryable: true } },
      { kind: "fail", failure: { kind: "transport", retryable: true } },
      { kind: "succeed" },
    ]);
    const delays: number[] = [];

    await expect(
      run(provider, { delays, policy: { maxAttempts: 2, jitterRatio: 0 } }),
    ).rejects.toBeInstanceOf(ModelProviderError);
    expect(provider.attempts).toBe(2);
    expect(delays).toHaveLength(1);
  });

  it("aborts the wait instead of finishing the backoff", async () => {
    const controller = new AbortController();
    const provider = scriptedProvider([
      { kind: "fail", failure: { kind: "transport", retryable: true } },
      { kind: "succeed" },
    ]);

    const pending = collectModelResponseWithRetry({
      provider,
      request: requestFixture(),
      signal: controller.signal,
      policy: { baseDelayMs: 5_000, maxDelayMs: 5_000, jitterRatio: 0 },
    });
    setTimeout(() => controller.abort(), 10);

    const error = (await pending.catch((caught: unknown) => caught)) as ModelProviderError;

    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.failure).toEqual({ kind: "aborted" });
    expect(provider.attempts).toBe(1);
  });

  it("validates the policy", async () => {
    const provider = scriptedProvider([{ kind: "succeed" }]);
    await expect(run(provider, { policy: { maxAttempts: 0 } })).rejects.toThrow(/maxAttempts/);
    await expect(run(provider, { policy: { baseDelayMs: -1 } })).rejects.toThrow(/baseDelayMs/);
    await expect(run(provider, { policy: { baseDelayMs: 10, maxDelayMs: 5 } })).rejects.toThrow(/maxDelayMs/);
    await expect(run(provider, { policy: { jitterRatio: 2 } })).rejects.toThrow(/jitterRatio/);
  });
});

describe("sleepWithSignal", () => {
  it("resolves after the delay and rejects when aborted", async () => {
    await expect(sleepWithSignal(1, new AbortController().signal)).resolves.toBeUndefined();

    const controller = new AbortController();
    const pending = sleepWithSignal(5_000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ failure: { kind: "aborted" } });

    const aborted = new AbortController();
    aborted.abort();
    await expect(sleepWithSignal(10, aborted.signal)).rejects.toMatchObject({
      failure: { kind: "aborted" },
    });
  });
});

describe("defaultModelRetryPolicy", () => {
  it("keeps a bounded default budget", () => {
    expect(defaultModelRetryPolicy.maxAttempts).toBe(3);
    expect(defaultModelRetryPolicy.maxDelayMs).toBeGreaterThanOrEqual(defaultModelRetryPolicy.baseDelayMs);
    expect(defaultModelRetryPolicy.jitterRatio).toBeLessThanOrEqual(1);
  });
});
