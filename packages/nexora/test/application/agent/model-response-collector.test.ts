import { describe, expect, it } from "vitest";

import {
  collectCompletedModelResponse,
  type ModelResponseDelta,
} from "../../../src/application/agent/model-response-collector.js";
import type { ModelProviderFailure, ModelRequest } from "../../../src/ports/model-provider.js";
import {
  collect,
  completed,
  deferred,
  expectFailure,
  providerFromValues,
  requestFixture,
  started,
} from "./model-response-collector-fixture.js";

describe("collectCompletedModelResponse", () => {
  it("revalidates and owns the request before sampling", async () => {
    const source = requestFixture();
    const mutableLimits = {
      ...source.limits,
      inputJson: { ...source.limits.inputJson },
      outputJson: { ...source.limits.outputJson },
    };
    const request: ModelRequest = {
      snapshot: source.snapshot,
      input: source.input,
      limits: mutableLimits,
    };
    let sampledRequest: ModelRequest | undefined;
    const collecting = collectCompletedModelResponse({
      provider: providerFromValues(
        [started, { type: "output_text.delta", providerItemId: "text-1", delta: "ok" }, completed],
        {
          sample: (ownedRequest) => {
            sampledRequest = ownedRequest;
          },
        },
      ),
      request,
      signal: new AbortController().signal,
    });

    expect(sampledRequest).not.toBe(request);
    expect(Object.isFrozen(sampledRequest)).toBe(true);
    expect(Object.isFrozen(sampledRequest?.limits)).toBe(true);
    expect(Object.isFrozen(sampledRequest?.snapshot.model.capabilities)).toBe(true);
    mutableLimits.maxEvents = 1;
    mutableLimits.maxTextBytes = 1;
    expect(Reflect.set(request.snapshot.model.capabilities, "toolCalls", false)).toBe(false);

    await expect(collecting).resolves.toMatchObject({ textItems: [{ text: "ok" }] });
  });

  it("rejects a provider mismatch before sampling", async () => {
    let sampleCalls = 0;
    const provider = {
      ...providerFromValues([], { sample: () => (sampleCalls += 1) }),
      id: "other",
    };

    await expectFailure(
      collectCompletedModelResponse({
        provider,
        request: requestFixture(),
        signal: new AbortController().signal,
      }),
      { kind: "protocol", code: "provider_mismatch", requestId: null },
    );
    expect(sampleCalls).toBe(0);
  });

  it("collects, groups, sorts, owns, and freezes a complete response", async () => {
    const payload = { continuation: ["synthetic"] };
    const result = await collect([
      started,
      { type: "output_text.delta", providerItemId: "text-1", delta: "Hel" },
      { type: "output_text.delta", providerItemId: "text-1", delta: "lo" },
      { type: "output_text.done", providerItemId: "text-1", text: "Hello" },
      { type: "reasoning_summary.done", providerItemId: "reasoning-1", text: "Checked." },
      {
        type: "tool_call.started",
        providerItemId: "tool-2",
        providerCallId: "provider-call-2",
        providerOutputIndex: 2,
        name: "read_file",
      },
      { type: "tool_call.arguments_delta", providerItemId: "tool-2", delta: '{"path":' },
      { type: "tool_call.arguments_delta", providerItemId: "tool-2", delta: '"b"}' },
      {
        type: "tool_call.done",
        providerItemId: "tool-2",
        providerCallId: "provider-call-2",
        providerOutputIndex: 2,
        name: "read_file",
        argumentsJson: '{"path":"b"}',
      },
      {
        type: "tool_call.started",
        providerItemId: "tool-1",
        providerCallId: "provider-call-1",
        providerOutputIndex: 1,
        name: "read_file",
      },
      {
        type: "tool_call.done",
        providerItemId: "tool-1",
        providerCallId: "provider-call-1",
        providerOutputIndex: 1,
        name: "read_file",
        argumentsJson: '{"path":"a"}',
      },
      {
        type: "provider_opaque_state",
        providerItemId: "reasoning-1",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload,
      },
      {
        type: "usage",
        serviceTier: "default",
        usage: {
          inputTokens: 10,
          outputTokens: 4,
          totalTokens: 14,
          cachedInputTokens: 3,
          reasoningOutputTokens: 2,
        },
      },
      completed,
    ]);
    payload.continuation[0] = "mutated";

    expect(result).toEqual({
      responseId: "response-1",
      requestId: "request-1",
      textItems: [{ providerItemId: "text-1", text: "Hello" }],
      reasoningSummaryItems: [{ providerItemId: "reasoning-1", text: "Checked." }],
      toolCalls: [
        {
          providerItemId: "tool-1",
          providerCallId: "provider-call-1",
          providerOutputIndex: 1,
          name: "read_file",
          argumentsJson: '{"path":"a"}',
        },
        {
          providerItemId: "tool-2",
          providerCallId: "provider-call-2",
          providerOutputIndex: 2,
          name: "read_file",
          argumentsJson: '{"path":"b"}',
        },
      ],
      opaqueStateItems: [
        {
          providerItemId: "reasoning-1",
          provider: "scripted",
          compatibilityKey: "scripted-model:v1",
          payloadVersion: 1,
          payload: { continuation: ["synthetic"] },
        },
      ],
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        totalTokens: 14,
        cachedInputTokens: 3,
        reasoningOutputTokens: 2,
      },
      serviceTier: "default",
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.textItems)).toBe(true);
    expect(Object.isFrozen(result.reasoningSummaryItems)).toBe(true);
    expect(Object.isFrozen(result.toolCalls)).toBe(true);
    expect(Object.isFrozen(result.opaqueStateItems)).toBe(true);
    for (const item of [
      ...result.textItems,
      ...result.reasoningSummaryItems,
      ...result.toolCalls,
      ...result.opaqueStateItems,
    ]) {
      expect(Object.isFrozen(item)).toBe(true);
    }
    expect(Object.isFrozen(result.usage)).toBe(true);
    expect(Object.isFrozen(result.opaqueStateItems[0]?.payload)).toBe(true);
    expect(
      Object.isFrozen(
        (result.opaqueStateItems[0]?.payload as { readonly continuation: readonly string[] })
          .continuation,
      ),
    ).toBe(true);
  });

  it("supports done-only and delta-only text with null usage", async () => {
    const result = await collect([
      started,
      { type: "output_text.done", providerItemId: "done-only", text: "done" },
      { type: "output_text.delta", providerItemId: "delta-only", delta: "del" },
      { type: "output_text.delta", providerItemId: "delta-only", delta: "ta" },
      { type: "reasoning_summary.delta", providerItemId: "reason", delta: "why" },
      completed,
    ]);

    expect(result.textItems).toEqual([
      { providerItemId: "done-only", text: "done" },
      { providerItemId: "delta-only", text: "delta" },
    ]);
    expect(result.reasoningSummaryItems).toEqual([{ providerItemId: "reason", text: "why" }]);
    expect(result.usage).toBeNull();
  });

  it("accepts ordinary and null-prototype event objects and emits owned frozen deltas in order", async () => {
    const first = Object.assign(Object.create(null) as object, started);
    const observed: ModelResponseDelta[] = [];
    const result = await collect(
      [
        first,
        { type: "output_text.delta", providerItemId: "text-1", delta: "a" },
        { type: "reasoning_summary.delta", providerItemId: "reason-1", delta: "b" },
        {
          type: "tool_call.started",
          providerItemId: "tool-1",
          providerCallId: "call-1",
          providerOutputIndex: 0,
          name: "read_file",
        },
        { type: "tool_call.arguments_delta", providerItemId: "tool-1", delta: "{}" },
        {
          type: "tool_call.done",
          providerItemId: "tool-1",
          providerCallId: "call-1",
          providerOutputIndex: 0,
          name: "read_file",
          argumentsJson: "{}",
        },
        completed,
      ],
      requestFixture(),
      async (delta) => {
        expect(Object.isFrozen(delta)).toBe(true);
        observed.push(delta);
        await Promise.resolve();
      },
    );

    expect(observed.map(({ type }) => type)).toEqual([
      "output_text.delta",
      "reasoning_summary.delta",
      "tool_call.arguments_delta",
    ]);
    expect(result.textItems[0]?.text).toBe("a");
  });

  it("awaits onDelta callbacks sequentially", async () => {
    const gate = deferred();
    const firstEntered = deferred();
    const calls: string[] = [];
    const collecting = collect(
      [
        started,
        { type: "output_text.delta", providerItemId: "text-1", delta: "a" },
        { type: "output_text.delta", providerItemId: "text-1", delta: "b" },
        completed,
      ],
      requestFixture(),
      async ({ delta }) => {
        calls.push(delta);
        if (delta === "a") {
          firstEntered.resolve();
          await gate.promise;
        }
      },
    );

    await firstEntered.promise;
    expect(calls).toEqual(["a"]);
    gate.resolve();
    await collecting;
    expect(calls).toEqual(["a", "b"]);
  });

  it("does not invoke onDelta before parsing, limits, and state validation succeed", async () => {
    let calls = 0;
    await expectFailure(
      collect(
        [started, { type: "output_text.delta", providerItemId: "text-1", delta: "你好" }],
        requestFixture({ limits: { maxTextBytes: 5 } }),
        () => {
          calls += 1;
        },
      ),
      { kind: "output_validation", code: "text_bytes_exceeded", requestId: "request-1" },
    );
    expect(calls).toBe(0);
  });


  describe("state machine", () => {
    it.each([
      ["before started", [{ type: "output_text.delta", providerItemId: "text-1", delta: "x" }], "response_not_started"],
      ["duplicate started", [started, started], "duplicate_response_started"],
      ["response ID mismatch", [started, { type: "response.completed", responseId: "other" }], "response_id_mismatch"],
      [
        "null failure response ID after start",
        [
          started,
          {
            type: "response.failed",
            responseId: null,
            failure: { kind: "transport", retryable: true },
          },
        ],
        "response_id_mismatch",
      ],
      [
        "failure request ID mismatch",
        [
          started,
          {
            type: "response.failed",
            responseId: "response-1",
            failure: { kind: "timeout", requestId: "other" },
          },
        ],
        "failure_request_id_mismatch",
      ],
      [
        "event after completed",
        [started, completed, { type: "output_text.delta", providerItemId: "late", delta: "x" }],
        "event_after_response_completed",
      ],
    ] as const)("rejects %s", async (name, events, code) => {
      await expectFailure(collect(events), {
        kind: "protocol",
        code,
        requestId: name === "before started" ? null : "request-1",
      });
    });

    it("rejects duplicate completion and deltas after item completion", async () => {
      for (const tail of [
        { type: "output_text.done", providerItemId: "text-1", text: "x" },
        { type: "output_text.delta", providerItemId: "text-1", delta: "x" },
      ]) {
        await expectFailure(
          collect([
            started,
            { type: "output_text.done", providerItemId: "text-1", text: "x" },
            tail,
          ]),
          { kind: "protocol", code: "output_item_already_done", requestId: "request-1" },
        );
      }
    });

    it("rejects text reconciliation and cross-kind provider item IDs", async () => {
      await expectFailure(
        collect([
          started,
          { type: "output_text.delta", providerItemId: "shared", delta: "a" },
          { type: "output_text.done", providerItemId: "shared", text: "b" },
        ]),
        {
          kind: "protocol",
          code: "output_item_reconciliation_failed",
          requestId: "request-1",
        },
      );
      await expectFailure(
        collect([
          started,
          { type: "output_text.delta", providerItemId: "shared", delta: "a" },
          { type: "reasoning_summary.delta", providerItemId: "shared", delta: "b" },
        ]),
        { kind: "protocol", code: "duplicate_output_item_id", requestId: "request-1" },
      );
    });

    it("enforces reasoning capability", async () => {
      await expectFailure(
        collect(
          [started, { type: "reasoning_summary.delta", providerItemId: "reason", delta: "x" }],
          requestFixture({ capabilities: { reasoningSummaries: false } }),
        ),
        {
          kind: "protocol",
          code: "reasoning_summaries_not_supported",
          requestId: "request-1",
        },
      );
    });

    it("requires complete, unique, reconcilable tool call identities", async () => {
      const toolStarted = {
        type: "tool_call.started",
        providerItemId: "tool-1",
        providerCallId: "call-1",
        providerOutputIndex: 0,
        name: "read_file",
      } as const;
      await expectFailure(
        collect([started, { type: "tool_call.arguments_delta", providerItemId: "tool-1", delta: "{}" }]),
        { kind: "protocol", code: "tool_call_not_started", requestId: "request-1" },
      );
      await expectFailure(collect([started, toolStarted, completed]), {
        kind: "protocol",
        code: "pending_tool_calls",
        requestId: "request-1",
      });
      await expectFailure(
        collect([
          started,
          toolStarted,
          {
            type: "tool_call.done",
            providerItemId: "tool-1",
            providerCallId: "different",
            providerOutputIndex: 0,
            name: "read_file",
            argumentsJson: "{}",
          },
        ]),
        { kind: "protocol", code: "tool_call_identity_mismatch", requestId: "request-1" },
      );
      await expectFailure(
        collect([
          started,
          toolStarted,
          { type: "tool_call.arguments_delta", providerItemId: "tool-1", delta: "[]" },
          {
            type: "tool_call.done",
            providerItemId: "tool-1",
            providerCallId: "call-1",
            providerOutputIndex: 0,
            name: "read_file",
            argumentsJson: "{}",
          },
        ]),
        {
          kind: "protocol",
          code: "tool_arguments_reconciliation_failed",
          requestId: "request-1",
        },
      );
    });

    it("rejects malformed tool JSON without exposing arguments", async () => {
      const rawArguments = "{secret-token";
      const error = await expectFailure(
        collect([
          started,
          {
            type: "tool_call.started",
            providerItemId: "tool-1",
            providerCallId: "call-1",
            providerOutputIndex: 0,
            name: "read_file",
          },
          {
            type: "tool_call.done",
            providerItemId: "tool-1",
            providerCallId: "call-1",
            providerOutputIndex: 0,
            name: "read_file",
            argumentsJson: rawArguments,
          },
        ]),
        {
          kind: "output_validation",
          code: "malformed_tool_arguments",
          requestId: "request-1",
        },
      );
      expect(error.message).not.toContain(rawArguments);
    });

    it.each([
      ["duplicate item", {
        type: "tool_call.started",
        providerItemId: "tool-1",
        providerCallId: "call-2",
        providerOutputIndex: 1,
        name: "read_file",
      }, "duplicate_tool_item_id"],
      ["duplicate call", {
        type: "tool_call.started",
        providerItemId: "tool-2",
        providerCallId: "call-1",
        providerOutputIndex: 1,
        name: "read_file",
      }, "duplicate_tool_call_id"],
      ["duplicate index", {
        type: "tool_call.started",
        providerItemId: "tool-2",
        providerCallId: "call-2",
        providerOutputIndex: 0,
        name: "read_file",
      }, "duplicate_provider_output_index"],
    ] as const)("rejects %s", async (_name, second, code) => {
      await expectFailure(
        collect([
          started,
          {
            type: "tool_call.started",
            providerItemId: "tool-1",
            providerCallId: "call-1",
            providerOutputIndex: 0,
            name: "read_file",
          },
          second,
        ]),
        { kind: "protocol", code, requestId: "request-1" },
      );
    });

    it("enforces tool and parallel-tool capabilities", async () => {
      const first = {
        type: "tool_call.started",
        providerItemId: "tool-1",
        providerCallId: "call-1",
        providerOutputIndex: 0,
        name: "read_file",
      } as const;
      await expectFailure(
        collect([started, first], requestFixture({ capabilities: { toolCalls: false, parallelToolCalls: false } })),
        { kind: "protocol", code: "tool_calls_not_supported", requestId: "request-1" },
      );
      const second = {
        ...first,
        providerItemId: "tool-2",
        providerCallId: "call-2",
        providerOutputIndex: 1,
      } as const;
      const expectedFailure: ModelProviderFailure = {
        kind: "protocol",
        code: "parallel_tool_calls_not_supported",
        requestId: "request-1",
      };
      await expectFailure(
        collect(
          [started, first, second],
          requestFixture({ capabilities: { parallelToolCalls: false } }),
        ),
        expectedFailure,
      );
      await expectFailure(
        collect(
          [started, first, { ...first, type: "tool_call.done", argumentsJson: "{}" }, second],
          requestFixture({ capabilities: { parallelToolCalls: false } }),
        ),
        expectedFailure,
      );
    });

    it.each([
      ["capability", { capabilities: { providerOpaqueState: false } }, {}, "provider_opaque_state_not_supported"],
      ["provider", {}, { provider: "other" }, "opaque_state_provider_mismatch"],
      ["compatibility", {}, { compatibilityKey: "other:v1" }, "opaque_state_compatibility_mismatch"],
    ] as const)("enforces opaque %s", async (_name, requestOptions, eventPatch, code) => {
      await expectFailure(
        collect(
          [
            started,
            {
              type: "provider_opaque_state",
              providerItemId: "opaque-1",
              provider: "scripted",
              compatibilityKey: "scripted-model:v1",
              payloadVersion: 1,
              payload: {},
              ...eventPatch,
            },
          ],
          requestFixture(requestOptions),
        ),
        { kind: "protocol", code, requestId: "request-1" },
      );
    });

    it.each([
      [
        "text then opaque",
        [
          { type: "output_text.done", providerItemId: "shared", text: "text" },
          {
            type: "provider_opaque_state",
            providerItemId: "shared",
            provider: "scripted",
            compatibilityKey: "scripted-model:v1",
            payloadVersion: 1,
            payload: {},
          },
        ],
      ],
      [
        "opaque then text",
        [
          {
            type: "provider_opaque_state",
            providerItemId: "shared",
            provider: "scripted",
            compatibilityKey: "scripted-model:v1",
            payloadVersion: 1,
            payload: {},
          },
          { type: "output_text.done", providerItemId: "shared", text: "text" },
        ],
      ],
      [
        "tool then opaque",
        [
          {
            type: "tool_call.started",
            providerItemId: "shared",
            providerCallId: "call-1",
            providerOutputIndex: 0,
            name: "read_file",
          },
          {
            type: "provider_opaque_state",
            providerItemId: "shared",
            provider: "scripted",
            compatibilityKey: "scripted-model:v1",
            payloadVersion: 1,
            payload: {},
          },
        ],
      ],
      [
        "opaque then tool",
        [
          {
            type: "provider_opaque_state",
            providerItemId: "shared",
            provider: "scripted",
            compatibilityKey: "scripted-model:v1",
            payloadVersion: 1,
            payload: {},
          },
          {
            type: "tool_call.started",
            providerItemId: "shared",
            providerCallId: "call-1",
            providerOutputIndex: 0,
            name: "read_file",
          },
        ],
      ],
    ] as const)("rejects provider item ID conflicts for %s", async (_name, events) => {
      await expectFailure(collect([started, ...events]), {
        kind: "protocol",
        code: "duplicate_output_item_id",
        requestId: "request-1",
      });
    });

    it("allows reasoning and opaque state to share a provider item ID in either order", async () => {
      const reasoning = {
        type: "reasoning_summary.done",
        providerItemId: "shared",
        text: "summary",
      } as const;
      const opaque = {
        type: "provider_opaque_state",
        providerItemId: "shared",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload: {},
      } as const;

      for (const events of [
        [reasoning, opaque],
        [opaque, reasoning],
      ]) {
        await expect(collect([started, ...events, completed])).resolves.toMatchObject({
          reasoningSummaryItems: [{ providerItemId: "shared", text: "summary" }],
          opaqueStateItems: [{ providerItemId: "shared", payload: {} }],
        });
      }
    });

    it("rejects duplicate opaque IDs and invalid versions", async () => {
      const opaque = {
        type: "provider_opaque_state",
        providerItemId: "opaque-1",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload: {},
      } as const;
      await expectFailure(collect([started, opaque, opaque]), {
        kind: "protocol",
        code: "duplicate_opaque_state_item_id",
        requestId: "request-1",
      });
      await expectFailure(collect([started, { ...opaque, payloadVersion: 0 }]), {
        kind: "protocol",
        code: "invalid_event",
        requestId: "request-1",
      });
    });
  });
});
