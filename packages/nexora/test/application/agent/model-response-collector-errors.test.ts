import { describe, expect, it } from "vitest";

import {
  collectCompletedModelResponse,
} from "../../../src/application/agent/model-response-collector.js";
import {
  ModelProviderError,
  type ModelProvider,
  type ModelProviderFailure,
  type ModelStreamEvent,
  type ResolvedModel,
} from "../../../src/ports/model-provider.js";
import {
  collect,
  completed,
  deferred,
  expectFailure,
  providerFromIterator,
  providerFromValues,
  requestFixture,
  resolvedModel,
  started,
} from "./model-response-collector-fixture.js";

describe("collectCompletedModelResponse", () => {
  describe("strict runtime parsing", () => {
    it.each([
      ["array", []],
      ["class", new (class EventValue { readonly type = "response.started"; })()],
      ["unknown", { type: "provider.future", data: null }],
      ["extra", { ...started, extra: true }],
      [
        "too many fields",
        Object.fromEntries([
          ["type", "response.completed"],
          ["responseId", "response-1"],
          ...Array.from({ length: 7 }, (_, index) => [`extra${index}`, index]),
        ]),
      ],
      ["unsafe integer", {
        type: "tool_call.started",
        providerItemId: "tool-1",
        providerCallId: "call-1",
        providerOutputIndex: Number.MAX_SAFE_INTEGER + 1,
        name: "read_file",
      }],
    ])("rejects %s event values", async (_name, value) => {
      await expectFailure(collect([started, value]), {
        kind: "protocol",
        code: _name === "unknown" ? "unknown_event" : "invalid_event",
        requestId: "request-1",
      });
    });

    it.each(["accessor", "symbol", "non-enumerable"] as const)(
      "rejects events with a %s property",
      async (kind) => {
        const event: Record<PropertyKey, unknown> = { ...completed };
        if (kind === "accessor") {
          Object.defineProperty(event, "responseId", { enumerable: true, get: () => "response-1" });
        } else if (kind === "symbol") {
          event[Symbol("hidden")] = true;
        } else {
          Object.defineProperty(event, "hidden", { enumerable: false, value: true });
        }
        await expectFailure(collect([started, event]), {
          kind: "protocol",
          code: "invalid_event",
          requestId: "request-1",
        });
      },
    );

    it("rejects proxy events before invoking traps", async () => {
      let getTrapCalls = 0;
      const event = new Proxy(completed, {
        get(target, property, receiver) {
          getTrapCalls += 1;
          return Reflect.get(target, property, receiver);
        },
      });

      const values: unknown[] = [started, event];
      const provider = providerFromIterator(() => ({
        next: async () =>
          values.length > 0
            ? { done: false, value: values.shift() }
            : { done: true, value: undefined },
      }));

      await expectFailure(
        collectCompletedModelResponse({
          provider,
          request: requestFixture(),
          signal: new AbortController().signal,
        }),
        { kind: "protocol", code: "invalid_event", requestId: "request-1" },
      );
      expect(getTrapCalls).toBe(0);
    });

    it("strictly parses nested response failures", async () => {
      await expectFailure(
        collect([
          started,
          {
            type: "response.failed",
            responseId: "response-1",
            failure: {
              kind: "http",
              status: 500,
              retryable: true,
              requestId: "request-1",
              extra: "no",
            },
          },
        ]),
        { kind: "protocol", code: "invalid_event", requestId: "request-1" },
      );
    });

    it.each([
      [
        "very overlong request ID",
        { kind: "timeout", requestId: `sentinel-${"x".repeat(100_000)}` },
      ],
      [
        "empty provider code",
        { kind: "stream_failed", providerCode: "", requestId: "request-1" },
      ],
      [
        "Bearer-like incomplete reason",
        { kind: "incomplete", reason: "Bearer sentinel-secret", requestId: "request-1" },
      ],
      [
        "non-identifier validation code",
        { kind: "output_validation", code: "sentinel🔥", requestId: "request-1" },
      ],
    ] as const)("rejects response failure metadata with %s", async (_name, failure) => {
      const error = await expectFailure(
        collect([
          started,
          { type: "response.failed", responseId: "response-1", failure },
        ]),
        { kind: "protocol", code: "invalid_event", requestId: "request-1" },
      );

      expect(error.message).not.toContain("sentinel");
      expect(JSON.stringify(error.failure)).not.toContain("sentinel");
    });
  });

  describe("usage and terminal failures", () => {
    it.each([
      { inputTokens: -1, outputTokens: 1, totalTokens: 0, cachedInputTokens: null, reasoningOutputTokens: null },
      { inputTokens: 1, outputTokens: 1, totalTokens: 3, cachedInputTokens: null, reasoningOutputTokens: null },
      { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: 2, reasoningOutputTokens: null },
      { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: 0.5, reasoningOutputTokens: null },
      { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: null, reasoningOutputTokens: 2 },
    ])("rejects invalid usage %#", async (usage) => {
      await expectFailure(collect([started, { type: "usage", serviceTier: null, usage }]), {
        kind: "output_validation",
        code: "invalid_usage",
        requestId: "request-1",
      });
    });

    it("rejects a malformed service tier", async () => {
      await expectFailure(
        collect([
          started,
          {
            type: "usage",
            serviceTier: "bad tier",
            usage: {
              inputTokens: 1,
              outputTokens: 1,
              totalTokens: 2,
              cachedInputTokens: null,
              reasoningOutputTokens: null,
            },
          },
        ]),
        { kind: "protocol", code: "invalid_event", requestId: "request-1" },
      );
    });

    it("rejects duplicate usage", async () => {
      const usage = {
        type: "usage",
        serviceTier: null,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          cachedInputTokens: null,
          reasoningOutputTokens: null,
        },
      } as const;
      await expectFailure(collect([started, usage, usage]), {
        kind: "protocol",
        code: "duplicate_usage",
        requestId: "request-1",
      });
    });

    it("reports unexpected EOF using only accepted semantic events", async () => {
      await expectFailure(
        collect([
          started,
          {
            type: "usage",
            serviceTier: null,
            usage: {
              inputTokens: 1,
              outputTokens: 1,
              totalTokens: 2,
              cachedInputTokens: null,
              reasoningOutputTokens: null,
            },
          },
        ]),
        {
          kind: "unexpected_eof",
          emittedItems: false,
          requestId: "request-1",
        },
      );
      await expectFailure(
        collect([started, { type: "output_text.delta", providerItemId: "text-1", delta: "x" }]),
        { kind: "unexpected_eof", emittedItems: true, requestId: "request-1" },
      );
    });

    it("propagates response.failed as its stable parsed failure", async () => {
      await expectFailure(
        collect([
          started,
          {
            type: "response.failed",
            responseId: "response-1",
            failure: { kind: "incomplete", reason: "max_output_tokens", requestId: "request-1" },
          },
        ]),
        { kind: "incomplete", reason: "max_output_tokens", requestId: "request-1" },
      );
    });

    it.each([
      ["started request ID only", "request-1", null],
      ["failure request ID only", null, "request-from-failure"],
      ["neither request ID", null, null],
    ] as const)(
      "propagates response.failed when %s is available",
      async (_name, startedRequestId, failureRequestId) => {
        const failure = {
          kind: "timeout" as const,
          requestId: failureRequestId,
        };
        await expectFailure(
          collect([
            { ...started, requestId: startedRequestId },
            { type: "response.failed", responseId: "response-1", failure },
          ]),
          failure,
        );
      },
    );

    it("propagates a terminal failure before response.started when no response ID exists", async () => {
      await expectFailure(
        collect([
          {
            type: "response.failed",
            responseId: null,
            failure: { kind: "http", status: 503, retryable: true, requestId: "provider-request-1" },
          },
        ]),
        { kind: "http", status: 503, retryable: true, requestId: "provider-request-1" },
      );
    });
  });

  describe("abort and iterator cleanup", () => {
    it("does not call sample when already aborted", async () => {
      let sampleCalls = 0;
      const controller = new AbortController();
      controller.abort(new Error("private abort reason"));
      await expectFailure(
        collectCompletedModelResponse({
          provider: providerFromValues([], { sample: () => (sampleCalls += 1) }),
          request: requestFixture(),
          signal: controller.signal,
        }),
        { kind: "aborted" },
      );
      expect(sampleCalls).toBe(0);
    });

    it.each([false, true])("aborts while waiting for %s-completed stream progress", async (afterCompleted) => {
      const waiting = deferred<IteratorResult<unknown>>();
      const enteredWait = deferred();
      const controller = new AbortController();
      let index = 0;
      let returnCalls = 0;
      let localSignal: AbortSignal | undefined;
      const prefix = afterCompleted ? [started, completed] : [started];
      const provider = providerFromIterator((signal) => {
        localSignal = signal;
        return {
          next: async () => {
            const value = prefix[index];
            index += 1;
            if (value) {
              return { done: false, value };
            }
            enteredWait.resolve();
            return waiting.promise;
          },
          return: async () => {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
      });
      const collecting = collectCompletedModelResponse({
        provider,
        request: requestFixture(),
        signal: controller.signal,
      });
      await enteredWait.promise;
      controller.abort(new Error("do not expose"));

      await expectFailure(collecting, { kind: "aborted" });
      expect(localSignal?.aborted).toBe(true);
      expect(returnCalls).toBe(1);
      waiting.resolve({ done: true, value: undefined });
    });

    it("lets parent cancellation interrupt a pending onDelta callback", async () => {
      const callbackEntered = deferred();
      const callbackPending = deferred();
      const controller = new AbortController();
      let returnCalls = 0;
      let localSignal: AbortSignal | undefined;
      const values: unknown[] = [
        started,
        { type: "output_text.delta", providerItemId: "text-1", delta: "x" },
      ];
      const provider = providerFromIterator((signal) => {
        localSignal = signal;
        return {
          next: async () => ({ done: false, value: values.shift() }),
          return: async () => {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
      });
      const collecting = collectCompletedModelResponse({
        provider,
        request: requestFixture(),
        signal: controller.signal,
        onDelta: async () => {
          callbackEntered.resolve();
          await callbackPending.promise;
        },
      });
      await callbackEntered.promise;
      controller.abort(new Error("private abort reason"));

      await expectFailure(collecting, { kind: "aborted" });
      expect(localSignal?.aborted).toBe(true);
      expect(returnCalls).toBe(1);
    });

    it("does not wait for a stalled iterator.return before reporting failure", async () => {
      const enteredWait = deferred();
      const pendingNext = deferred<IteratorResult<unknown>>();
      const pendingReturn = deferred<IteratorResult<unknown>>();
      const controller = new AbortController();
      let calls = 0;
      let returnCalls = 0;
      const provider = providerFromIterator(() => ({
        next: async () => {
          calls += 1;
          if (calls === 1) {
            return { done: false, value: started };
          }
          enteredWait.resolve();
          return pendingNext.promise;
        },
        return: async () => {
          returnCalls += 1;
          return pendingReturn.promise;
        },
      }));
      const collecting = collectCompletedModelResponse({
        provider,
        request: requestFixture(),
        signal: controller.signal,
      });
      await enteredWait.promise;
      controller.abort();

      await expectFailure(collecting, { kind: "aborted" });
      expect(returnCalls).toBe(1);
      pendingNext.resolve({ done: true, value: undefined });
      pendingReturn.resolve({ done: true, value: undefined });
    });

    it("calls iterator.return once on failure, ignores cleanup errors, and does not abort parent", async () => {
      const parent = new AbortController();
      let returnCalls = 0;
      let localSignal: AbortSignal | undefined;
      const values: unknown[] = [started, { type: "unknown" }];
      const provider = providerFromIterator((signal) => {
        localSignal = signal;
        return {
          next: async () => ({ done: false, value: values.shift() }),
          return: async () => {
            returnCalls += 1;
            throw new Error("cleanup secret");
          },
        };
      });

      const error = await expectFailure(
        collectCompletedModelResponse({ provider, request: requestFixture(), signal: parent.signal }),
        { kind: "protocol", code: "unknown_event", requestId: "request-1" },
      );
      expect(error.message).not.toContain("cleanup secret");
      expect(returnCalls).toBe(1);
      expect(localSignal?.aborted).toBe(true);
      expect(parent.signal.aborted).toBe(false);
    });

    it("does not call iterator.return after normal EOF", async () => {
      let returnCalls = 0;
      const values: unknown[] = [started, completed];
      const provider = providerFromIterator(() => ({
        next: async () =>
          values.length > 0
            ? { done: false, value: values.shift() }
            : { done: true, value: undefined },
        return: async () => {
          returnCalls += 1;
          return { done: true, value: undefined };
        },
      }));
      await collectCompletedModelResponse({
        provider,
        request: requestFixture(),
        signal: new AbortController().signal,
      });
      expect(returnCalls).toBe(0);
    });

    it.each(["sample", "async iterator"] as const)(
      "maps a synchronous %s failure without leaking details or closing an unestablished iterator",
      async (stage) => {
        const secret = `${stage} secret`;
        let returnCalls = 0;
        const stream: AsyncIterable<ModelStreamEvent> & AsyncIterator<ModelStreamEvent> = {
          [Symbol.asyncIterator]() {
            throw new Error(secret);
          },
          next: async () => ({ done: true, value: undefined }),
          return: async () => {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
        const provider: ModelProvider = {
          id: "scripted",
          async resolveModel(): Promise<ResolvedModel> {
            return resolvedModel();
          },
          sample(): AsyncIterable<ModelStreamEvent> {
            if (stage === "sample") {
              throw new Error(secret);
            }
            return stream;
          },
        };

        const error = await expectFailure(
          collectCompletedModelResponse({
            provider,
            request: requestFixture(),
            signal: new AbortController().signal,
          }),
          { kind: "stream_failed", providerCode: null, requestId: null },
        );
        expect(error.message).toBe("Model provider stream failed");
        expect(error.message).not.toContain(secret);
        expect(returnCalls).toBe(0);
      },
    );

    it("maps unknown provider errors without leaking their message", async () => {
      const values: unknown[] = [started];
      const provider = providerFromIterator(() => ({
        next: async () => {
          if (values.length > 0) {
            return { done: false, value: values.shift() };
          }
          throw new Error("raw provider secret");
        },
        return: async () => ({ done: true, value: undefined }),
      }));
      const error = await expectFailure(
        collectCompletedModelResponse({
          provider,
          request: requestFixture(),
          signal: new AbortController().signal,
        }),
        { kind: "stream_failed", providerCode: null, requestId: "request-1" },
      );
      expect(error.message).not.toContain("raw provider secret");
    });

    it("rejects proxied throwables without invoking traps or skipping cleanup", async () => {
      const secret = "proxy-trap-sentinel-secret";
      const proxiedError = new Proxy(
        new ModelProviderError("raw provider sentinel secret", {
          kind: "transport",
          retryable: true,
        }),
        {
          getPrototypeOf() {
            throw new Error(secret);
          },
        },
      );
      const values: unknown[] = [started];
      let localSignal: AbortSignal | undefined;
      let returnCalls = 0;
      const provider = providerFromIterator((signal) => {
        localSignal = signal;
        return {
          next: async () => {
            if (values.length > 0) {
              return { done: false, value: values.shift() };
            }
            throw proxiedError;
          },
          return: async () => {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
      });

      const error = await expectFailure(
        collectCompletedModelResponse({
          provider,
          request: requestFixture(),
          signal: new AbortController().signal,
        }),
        { kind: "stream_failed", providerCode: null, requestId: "request-1" },
      );

      expect(error.message).toBe("Model provider stream failed");
      expect(error.message).not.toContain("sentinel");
      expect(JSON.stringify(error.failure)).not.toContain("sentinel");
      expect(localSignal?.aborted).toBe(true);
      expect(returnCalls).toBe(1);
    });

    it("revalidates provider ModelProviderError without leaking its message or identity", async () => {
      const providerError = new ModelProviderError("raw provider secret", {
        kind: "transport",
        retryable: true,
      });
      const provider = providerFromIterator(() => ({
        next: async () => {
          throw providerError;
        },
        return: async () => ({ done: true, value: undefined }),
      }));
      const caught = await expectFailure(
        collectCompletedModelResponse({
          provider,
          request: requestFixture(),
          signal: new AbortController().signal,
        }),
        { kind: "transport", retryable: true },
      );
      expect(caught).not.toBe(providerError);
      expect(caught.message).toBe("Model provider request failed");
      expect(caught.message).not.toContain("raw provider secret");
    });

    it("downgrades malformed thrown Provider failures to a stable stream failure", async () => {
      const providerError = new ModelProviderError("raw provider secret", {
        kind: "timeout",
        requestId: "request-1",
      });
      (providerError as unknown as { failure: unknown }).failure = {
        kind: "timeout",
        requestId: "request-1",
        extra: "private failure detail",
      };
      const values: unknown[] = [started];
      const provider = providerFromIterator(() => ({
        next: async () => {
          if (values.length > 0) {
            return { done: false, value: values.shift() };
          }
          throw providerError;
        },
        return: async () => ({ done: true, value: undefined }),
      }));

      const caught = await expectFailure(
        collectCompletedModelResponse({
          provider,
          request: requestFixture(),
          signal: new AbortController().signal,
        }),
        { kind: "stream_failed", providerCode: null, requestId: "request-1" },
      );
      expect(caught.message).not.toContain("raw provider secret");
      expect(caught.message).not.toContain("private failure detail");
    });

    it.each([
      [
        "very overlong request ID",
        { kind: "timeout", requestId: `sentinel-${"x".repeat(100_000)}` },
      ],
      [
        "Bearer-like provider code",
        { kind: "stream_failed", providerCode: "Bearer sentinel-secret", requestId: "request-1" },
      ],
      [
        "non-identifier incomplete reason",
        { kind: "incomplete", reason: "sentinel🔥", requestId: "request-1" },
      ],
      ["empty protocol code", { kind: "protocol", code: "", requestId: "request-1" }],
    ] as const)("downgrades thrown Provider errors with %s metadata", async (_name, failure) => {
      const providerError = new ModelProviderError(
        "raw provider sentinel secret",
        failure as ModelProviderFailure,
      );
      const values: unknown[] = [started];
      const provider = providerFromIterator(() => ({
        next: async () => {
          if (values.length > 0) {
            return { done: false, value: values.shift() };
          }
          throw providerError;
        },
        return: async () => ({ done: true, value: undefined }),
      }));

      const error = await expectFailure(
        collectCompletedModelResponse({
          provider,
          request: requestFixture(),
          signal: new AbortController().signal,
        }),
        { kind: "stream_failed", providerCode: null, requestId: "request-1" },
      );

      expect(error.message).toBe("Model provider stream failed");
      expect(error.message).not.toContain("sentinel");
      expect(JSON.stringify(error.failure)).not.toContain("sentinel");
    });

    it("preserves a null request ID in a valid thrown Provider failure", async () => {
      const values: unknown[] = [started];
      const provider = providerFromIterator(() => ({
        next: async () => {
          if (values.length > 0) {
            return { done: false, value: values.shift() };
          }
          throw new ModelProviderError("raw provider secret", {
            kind: "timeout",
            requestId: null,
          });
        },
        return: async () => ({ done: true, value: undefined }),
      }));

      await expectFailure(
        collectCompletedModelResponse({
          provider,
          request: requestFixture(),
          signal: new AbortController().signal,
        }),
        { kind: "timeout", requestId: null },
      );
    });

    it("rejects a mismatched request ID in a thrown Provider failure", async () => {
      const values: unknown[] = [started];
      const provider = providerFromIterator(() => ({
        next: async () => {
          if (values.length > 0) {
            return { done: false, value: values.shift() };
          }
          throw new ModelProviderError("raw provider secret", {
            kind: "timeout",
            requestId: "other-request",
          });
        },
        return: async () => ({ done: true, value: undefined }),
      }));

      const caught = await expectFailure(
        collectCompletedModelResponse({
          provider,
          request: requestFixture(),
          signal: new AbortController().signal,
        }),
        { kind: "protocol", code: "failure_request_id_mismatch", requestId: "request-1" },
      );
      expect(caught.message).not.toContain("raw provider secret");
    });

    it("prefers parent cancellation over a concurrent provider error", async () => {
      const controller = new AbortController();
      let calls = 0;
      const provider = providerFromIterator(() => ({
        next: async () => {
          calls += 1;
          if (calls === 1) {
            return { done: false, value: started };
          }
          controller.abort(new Error("private abort reason"));
          throw new ModelProviderError("provider failure", {
            kind: "transport",
            retryable: true,
          });
        },
        return: async () => ({ done: true, value: undefined }),
      }));

      await expectFailure(
        collectCompletedModelResponse({ provider, request: requestFixture(), signal: controller.signal }),
        { kind: "aborted" },
      );
    });

    it("propagates the original onDelta error after aborting and cleaning up", async () => {
      const callbackError = new Error("callback failed");
      let returnCalls = 0;
      let localSignal: AbortSignal | undefined;
      const values: unknown[] = [
        started,
        { type: "output_text.delta", providerItemId: "text-1", delta: "x" },
      ];
      const provider = providerFromIterator((signal) => {
        localSignal = signal;
        return {
          next: async () => ({ done: false, value: values.shift() }),
          return: async () => {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
      });
      const caught = await collectCompletedModelResponse({
        provider,
        request: requestFixture(),
        signal: new AbortController().signal,
        onDelta: () => {
          throw callbackError;
        },
      }).catch((error: unknown) => error);

      expect(caught).toBe(callbackError);
      expect(returnCalls).toBe(1);
      expect(localSignal?.aborted).toBe(true);
    });
  });
});
