import { describe, expect, it } from "vitest";

import {
  collect,
  completed,
  eventBytes,
  expectFailure,
  requestFixture,
  started,
} from "./model-response-collector-fixture.js";

describe("collectCompletedModelResponse", () => {
  describe("bounded accumulation", () => {
    it("enforces event count at the exact boundary", async () => {
      await expect(collect([started, completed], requestFixture({ limits: { maxEvents: 2 } }))).resolves.toBeDefined();
      await expectFailure(collect([started, completed], requestFixture({ limits: { maxEvents: 1 } })), {
        kind: "output_validation",
        code: "event_limit_exceeded",
        requestId: "request-1",
      });
    });

    it("enforces per-event and aggregate envelope bytes at exact boundaries", async () => {
      const events = [started, completed];
      const largest = Math.max(...events.map(eventBytes));
      const total = events.reduce((sum, event) => sum + eventBytes(event), 0);
      await expect(
        collect(events, requestFixture({ limits: { maxEventBytes: largest, maxResponseBytes: total } })),
      ).resolves.toBeDefined();
      await expectFailure(
        collect(events, requestFixture({ limits: { maxEventBytes: largest - 1 } })),
        { kind: "output_validation", code: "event_bytes_exceeded", requestId: null },
      );
      await expectFailure(
        collect(events, requestFixture({ limits: { maxResponseBytes: total - 1 } })),
        { kind: "output_validation", code: "response_bytes_exceeded", requestId: "request-1" },
      );
    });

    it.each([
      [
        "escaped strings",
        {
          type: "output_text.delta",
          providerItemId: "text-escaped",
          delta: 'quote:" slash:\\ controls:\b\f\n\r\t'.repeat(8),
        },
      ],
      [
        "emoji strings",
        {
          type: "output_text.delta",
          providerItemId: "text-emoji",
          delta: "😀".repeat(32),
        },
      ],
      [
        "lone surrogate strings",
        {
          type: "output_text.delta",
          providerItemId: "text-surrogate",
          delta: "\ud800A\udc00",
        },
      ],
      [
        "nested opaque JSON",
        {
          type: "provider_opaque_state",
          providerItemId: "opaque-nested",
          provider: "scripted",
          compatibilityKey: "scripted-model:v1",
          payloadVersion: 1,
          payload: {
            ['escaped-key-"\\\n😀']: '"\\\n',
            values: ["😀", true, false, null, -0, 1.5, { nested: "值" }],
          },
        },
      ],
    ] as const)("counts %s event JSON exactly at the limit and one byte over", async (_name, event) => {
      const exactBytes = eventBytes(event);

      await expect(
        collect(
          [started, event, completed],
          requestFixture({ limits: { maxEventBytes: exactBytes } }),
        ),
      ).resolves.toBeDefined();
      await expectFailure(
        collect([started, event], requestFixture({ limits: { maxEventBytes: exactBytes - 1 } })),
        { kind: "output_validation", code: "event_bytes_exceeded", requestId: "request-1" },
      );
    });

    it("rejects a huge delta at the event limit without exposing its content", async () => {
      const content = `sentinel-private-${"x".repeat(1_000_000)}`;
      let callbackCalls = 0;
      const error = await expectFailure(
        collect(
          [started, { type: "output_text.delta", providerItemId: "text-1", delta: content }],
          requestFixture({ limits: { maxEventBytes: 256, maxTextBytes: 2_000_000 } }),
          () => {
            callbackCalls += 1;
          },
        ),
        { kind: "output_validation", code: "event_bytes_exceeded", requestId: "request-1" },
      );

      expect(callbackCalls).toBe(0);
      expect(error.message).not.toContain("sentinel-private");
      expect(JSON.stringify(error.failure)).not.toContain("sentinel-private");
    });

    it("rejects highly escaped strings without serializing the complete string", async () => {
      const content = "\u0000".repeat(50_000);
      const stringify = JSON.stringify;
      JSON.stringify = ((value: unknown) => {
        if (value === content) {
          throw new Error("complete string serialization attempted");
        }
        return stringify(value);
      }) as typeof JSON.stringify;

      try {
        await expectFailure(
          collect(
            [started, { type: "output_text.delta", providerItemId: "text-1", delta: content }],
            requestFixture({
              limits: { maxEventBytes: 60_000, maxTextBytes: 1_000_000 },
            }),
          ),
          { kind: "output_validation", code: "event_bytes_exceeded", requestId: "request-1" },
        );
      } finally {
        JSON.stringify = stringify;
      }
    });

    it.each([
      ["CJK text", "output_text.delta", "你好", "maxTextBytes", 6, "text_bytes_exceeded"],
      ["emoji reasoning", "reasoning_summary.delta", "😀", "maxReasoningSummaryBytes", 4, "reasoning_summary_bytes_exceeded"],
    ] as const)(
      "counts %s UTF-8 bytes exactly",
      async (_name, type, delta, limitName, exact, code) => {
        const event = { type, providerItemId: "item-1", delta };
        await expect(
          collect(
            [started, event, completed],
            requestFixture({ limits: { [limitName]: exact } }),
          ),
        ).resolves.toBeDefined();
        await expectFailure(
          collect(
            [started, event, completed],
            requestFixture({ limits: { [limitName]: exact - 1 } }),
          ),
          { kind: "output_validation", code, requestId: "request-1" },
        );
      },
    );

    it("counts a surrogate pair split across deltas as one UTF-8 scalar", async () => {
      const events = [
        started,
        { type: "output_text.delta", providerItemId: "text-1", delta: "\ud83d" },
        { type: "output_text.delta", providerItemId: "text-1", delta: "\ude00" },
        completed,
      ];
      await expect(
        collect(events, requestFixture({ limits: { maxTextBytes: 4 } })),
      ).resolves.toMatchObject({ textItems: [{ text: "😀" }] });
      await expectFailure(
        collect(events, requestFixture({ limits: { maxTextBytes: 3 } })),
        { kind: "output_validation", code: "text_bytes_exceeded", requestId: "request-1" },
      );
    });

    it.each([
      ["text", "output_text.delta", "maxTextBytes", "text_bytes_exceeded"],
      [
        "reasoning",
        "reasoning_summary.delta",
        "maxReasoningSummaryBytes",
        "reasoning_summary_bytes_exceeded",
      ],
    ] as const)(
      "keeps a pending high surrogate across an empty %s delta",
      async (_name, type, limitName, code) => {
        const events = [
          started,
          { type, providerItemId: "item-1", delta: "\ud83d" },
          { type, providerItemId: "item-1", delta: "" },
          { type, providerItemId: "item-1", delta: "\ude00" },
          completed,
        ];
        await expect(
          collect(events, requestFixture({ limits: { [limitName]: 4 } })),
        ).resolves.toBeDefined();
        await expectFailure(
          collect(events, requestFixture({ limits: { [limitName]: 3 } })),
          { kind: "output_validation", code, requestId: "request-1" },
        );
      },
    );

    it.each([
      ["text", "output_text.delta", "maxTextBytes", "text_bytes_exceeded"],
      [
        "reasoning",
        "reasoning_summary.delta",
        "maxReasoningSummaryBytes",
        "reasoning_summary_bytes_exceeded",
      ],
    ] as const)(
      "reserves a trailing high surrogate before publishing %s and counts following ASCII exactly",
      async (_name, type, limitName, code) => {
        const high = { type, providerItemId: "item-1", delta: "\ud83d" };
        const ascii = { type, providerItemId: "item-1", delta: "A" };
        await expect(
          collect(
            [started, high, ascii, completed],
            requestFixture({ limits: { [limitName]: 4 } }),
          ),
        ).resolves.toBeDefined();
        await expectFailure(
          collect(
            [started, high, ascii],
            requestFixture({ limits: { [limitName]: 3 } }),
          ),
          { kind: "output_validation", code, requestId: "request-1" },
        );

        let callbackCalls = 0;
        await expectFailure(
          collect(
            [started, high],
            requestFixture({ limits: { [limitName]: 2 } }),
            () => {
              callbackCalls += 1;
            },
          ),
          { kind: "output_validation", code, requestId: "request-1" },
        );
        expect(callbackCalls).toBe(0);
      },
    );

    it("does not charge matching text done content twice", async () => {
      const events = [
        started,
        { type: "output_text.delta", providerItemId: "text-1", delta: "你好" },
        { type: "output_text.done", providerItemId: "text-1", text: "你好" },
        completed,
      ];
      await expect(
        collect(events, requestFixture({ limits: { maxTextBytes: 6 } })),
      ).resolves.toBeDefined();
    });

    it("enforces per-call tool argument bytes at exact boundaries", async () => {
      const argumentsJson = '{"值":"😀"}';
      const bytes = new TextEncoder().encode(argumentsJson).byteLength;
      const events = [
        started,
        {
          type: "tool_call.started",
          providerItemId: "tool-1",
          providerCallId: "call-1",
          providerOutputIndex: 0,
          name: "read_file",
        },
        { type: "tool_call.arguments_delta", providerItemId: "tool-1", delta: '{"值":"\ud83d' },
        { type: "tool_call.arguments_delta", providerItemId: "tool-1", delta: "" },
        { type: "tool_call.arguments_delta", providerItemId: "tool-1", delta: '\ude00"}' },
        {
          type: "tool_call.done",
          providerItemId: "tool-1",
          providerCallId: "call-1",
          providerOutputIndex: 0,
          name: "read_file",
          argumentsJson,
        },
        completed,
      ];
      await expect(
        collect(events, requestFixture({ limits: { maxToolArgumentsBytes: bytes } })),
      ).resolves.toBeDefined();
      await expectFailure(
        collect(events, requestFixture({ limits: { maxToolArgumentsBytes: bytes - 1 } })),
        {
          kind: "output_validation",
          code: "tool_arguments_bytes_exceeded",
          requestId: "request-1",
        },
      );
    });

    it("reserves a trailing high surrogate in tool arguments and counts following ASCII exactly", async () => {
      const toolStarted = {
        type: "tool_call.started",
        providerItemId: "tool-1",
        providerCallId: "call-1",
        providerOutputIndex: 0,
        name: "read_file",
      } as const;
      const prefix = '{"value":"';
      const highDelta = {
        type: "tool_call.arguments_delta",
        providerItemId: "tool-1",
        delta: `${prefix}\ud83d`,
      } as const;
      const asciiDelta = {
        type: "tool_call.arguments_delta",
        providerItemId: "tool-1",
        delta: 'A"}',
      } as const;
      const argumentsJson = `${prefix}\ud83dA"}`;
      const exactBytes = new TextEncoder().encode(argumentsJson).byteLength;
      await expect(
        collect(
          [
            started,
            toolStarted,
            highDelta,
            { ...highDelta, delta: "" },
            asciiDelta,
            { ...toolStarted, type: "tool_call.done", argumentsJson },
            completed,
          ],
          requestFixture({ limits: { maxToolArgumentsBytes: exactBytes } }),
        ),
      ).resolves.toBeDefined();
      await expectFailure(
        collect(
          [started, toolStarted, highDelta, asciiDelta],
          requestFixture({ limits: { maxToolArgumentsBytes: exactBytes - 1 } }),
        ),
        {
          kind: "output_validation",
          code: "tool_arguments_bytes_exceeded",
          requestId: "request-1",
        },
      );

      let callbackCalls = 0;
      const beforeReservedHigh = new TextEncoder().encode(prefix).byteLength + 2;
      await expectFailure(
        collect(
          [started, toolStarted, highDelta],
          requestFixture({ limits: { maxToolArgumentsBytes: beforeReservedHigh } }),
          () => {
            callbackCalls += 1;
          },
        ),
        {
          kind: "output_validation",
          code: "tool_arguments_bytes_exceeded",
          requestId: "request-1",
        },
      );
      expect(callbackCalls).toBe(0);
    });

    it("enforces tool call count at the exact boundary", async () => {
      const tool = {
        type: "tool_call.started",
        providerItemId: "tool-1",
        providerCallId: "call-1",
        providerOutputIndex: 0,
        name: "read_file",
      } as const;
      const toolDone = { ...tool, type: "tool_call.done", argumentsJson: "{}" } as const;
      await expect(
        collect([started, tool, toolDone, completed], requestFixture({ limits: { maxToolCalls: 1 } })),
      ).resolves.toBeDefined();
      await expectFailure(
        collect(
          [
            started,
            tool,
            toolDone,
            { ...tool, providerItemId: "tool-2", providerCallId: "call-2", providerOutputIndex: 1 },
          ],
          requestFixture({ limits: { maxToolCalls: 1 } }),
        ),
        { kind: "output_validation", code: "tool_call_limit_exceeded", requestId: "request-1" },
      );
    });

    it("uses complete opaque envelopes for item and total byte limits", async () => {
      const opaque = {
        type: "provider_opaque_state",
        providerItemId: "opaque-1",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload: { value: "你好😀" },
      } as const;
      const bytes = eventBytes(opaque);
      await expect(
        collect(
          [started, opaque, completed],
          requestFixture({
            limits: {
              maxOpaqueStateItems: 1,
              maxOpaqueStateBytes: bytes,
              maxTotalOpaqueStateBytes: bytes,
            },
          }),
        ),
      ).resolves.toBeDefined();
      await expectFailure(
        collect([started, opaque], requestFixture({ limits: { maxOpaqueStateBytes: bytes - 1 } })),
        { kind: "output_validation", code: "opaque_state_bytes_exceeded", requestId: "request-1" },
      );
      const second = { ...opaque, providerItemId: "opaque-2" };
      const totalBytes = bytes + eventBytes(second);
      await expect(
        collect(
          [started, opaque, second, completed],
          requestFixture({ limits: { maxOpaqueStateItems: 2, maxTotalOpaqueStateBytes: totalBytes } }),
        ),
      ).resolves.toBeDefined();
      await expectFailure(
        collect(
          [started, opaque, second],
          requestFixture({ limits: { maxTotalOpaqueStateBytes: totalBytes - 1 } }),
        ),
        {
          kind: "output_validation",
          code: "total_opaque_state_bytes_exceeded",
          requestId: "request-1",
        },
      );
      await expectFailure(
        collect(
          [started, opaque, second],
          requestFixture({ limits: { maxOpaqueStateItems: 1 } }),
        ),
        {
          kind: "output_validation",
          code: "opaque_state_item_limit_exceeded",
          requestId: "request-1",
        },
      );
    });

    it("validates and clones opaque payloads with outputJson limits", async () => {
      const getterCalled = { value: false };
      const payload = Object.defineProperty({}, "secret", {
        enumerable: true,
        get: () => {
          getterCalled.value = true;
          return "never";
        },
      });
      const opaque = {
        type: "provider_opaque_state",
        providerItemId: "opaque-1",
        provider: "scripted",
        compatibilityKey: "scripted-model:v1",
        payloadVersion: 1,
        payload,
      };
      const error = await expectFailure(collect([started, opaque]), {
        kind: "output_validation",
        code: "invalid_opaque_state_payload",
        requestId: "request-1",
      });
      expect(getterCalled.value).toBe(false);
      expect(error.message).not.toContain("secret");

      await expectFailure(
        collect([started, { ...opaque, payload: { value: "你好" } }], requestFixture({ outputJson: { maxStringBytes: 5 } })),
        {
          kind: "output_validation",
          code: "invalid_opaque_state_payload",
          requestId: "request-1",
        },
      );
      await expectFailure(
        collect(
          [started, { ...opaque, payload: { ["k".repeat(64)]: null } }],
          requestFixture({ outputJson: { maxStringBytes: 8 } }),
        ),
        {
          kind: "output_validation",
          code: "invalid_opaque_state_payload",
          requestId: "request-1",
        },
      );
    });

    it.each([
      ["maxDepth", 1, { value: null }, { value: { nested: null } }],
      ["maxArrayItems", 1, [null], [null, null]],
      ["maxNodes", 2, { value: null }, { value: [null] }],
      ["maxTotalBytes", 3, "x", "xx"],
    ] as const)(
      "enforces opaque outputJson %s at the exact boundary",
      async (limitName, exact, acceptedPayload, rejectedPayload) => {
        const opaque = (payload: unknown) => ({
          type: "provider_opaque_state",
          providerItemId: "opaque-1",
          provider: "scripted",
          compatibilityKey: "scripted-model:v1",
          payloadVersion: 1,
          payload,
        });
        const request = requestFixture({ outputJson: { [limitName]: exact } });

        await expect(collect([started, opaque(acceptedPayload), completed], request)).resolves.toBeDefined();
        await expectFailure(collect([started, opaque(rejectedPayload)], request), {
          kind: "output_validation",
          code: "invalid_opaque_state_payload",
          requestId: "request-1",
        });
      },
    );

    it("rejects opaque objects that exceed the entry limit", async () => {
      const payload = Object.fromEntries(
        Array.from({ length: 9 }, (_, index) => [`field${index}`, index]),
      );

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
              payload,
            },
          ],
          requestFixture({ outputJson: { maxObjectEntries: 8 } }),
        ),
        {
          kind: "output_validation",
          code: "invalid_opaque_state_payload",
          requestId: "request-1",
        },
      );
    });

    it("rejects proxy opaque payloads before invoking traps", async () => {
      let getTrapCalls = 0;
      const payload = new Proxy(
        { secret: "never" },
        {
          get(target, property, receiver) {
            getTrapCalls += 1;
            return Reflect.get(target, property, receiver);
          },
        },
      );

      await expectFailure(
        collect([
          started,
          {
            type: "provider_opaque_state",
            providerItemId: "opaque-1",
            provider: "scripted",
            compatibilityKey: "scripted-model:v1",
            payloadVersion: 1,
            payload,
          },
        ]),
        {
          kind: "output_validation",
          code: "invalid_opaque_state_payload",
          requestId: "request-1",
        },
      );
      expect(getTrapCalls).toBe(0);
    });

    it("rejects unsafe opaque array shapes and cycles without invoking accessors", async () => {
      class CustomArray extends Array<unknown> {}
      const customArray = new CustomArray();
      customArray.push("value");
      let accessorCalls = 0;
      const accessorArray = ["value"];
      Object.defineProperty(accessorArray, "0", {
        enumerable: true,
        get: () => {
          accessorCalls += 1;
          return "never";
        },
      });
      const symbolArray = ["value"];
      Object.defineProperty(symbolArray, Symbol("hidden"), { enumerable: true, value: true });
      const nonEnumerableArray = ["value"];
      Object.defineProperty(nonEnumerableArray, "hidden", { enumerable: false, value: true });
      const cycle: { self?: unknown } = {};
      cycle.self = cycle;

      for (const payload of [
        customArray,
        accessorArray,
        symbolArray,
        nonEnumerableArray,
        cycle,
      ]) {
        await expectFailure(
          collect([
            started,
            {
              type: "provider_opaque_state",
              providerItemId: "opaque-1",
              provider: "scripted",
              compatibilityKey: "scripted-model:v1",
              payloadVersion: 1,
              payload,
            },
          ]),
          {
            kind: "output_validation",
            code: "invalid_opaque_state_payload",
            requestId: "request-1",
          },
        );
      }
      expect(accessorCalls).toBe(0);
    });
  });

});
