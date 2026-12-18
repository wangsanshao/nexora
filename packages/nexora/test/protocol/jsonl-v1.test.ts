import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { PublicDraftEvent } from "../../src/application/projection/public-draft-events.js";
import {
  createJsonlV1Result,
  encodeJsonlV1Event,
  jsonlV1Protocol,
  jsonlV1Version,
  projectPublicDraftToJsonlV1,
  projectTransportEventToJsonlV1,
} from "../../src/protocol/jsonl/v1/index.js";
import type { TransportEvent } from "../../src/transports/in-process/in-process-transport.js";

function draft(event: PublicDraftEvent, sequence: number): TransportEvent {
  return { kind: "event", sequence, event };
}

describe("jsonl/v1", () => {
  it("matches the golden stream fixture byte for byte", () => {
    const stream: TransportEvent[] = [
      draft({ protocol: "nexora.public.draft", version: 0, type: "turn", status: "turn.queued", threadId: "thread-golden", turnId: "turn-golden-1" }, 1),
      draft({ protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "user_message", itemId: "model-item-1", turnId: "turn-golden-1" }, 2),
      draft({ protocol: "nexora.public.draft", version: 0, type: "tool_call", itemId: "model-item-2", callId: "tool-call-1", callIndex: 0, name: "read_file", argumentsHash: "sha256:aaaa" }, 3),
      draft({ protocol: "nexora.public.draft", version: 0, type: "tool_output", itemId: "model-item-3", callId: "tool-call-1", callIndex: 0, status: "ok", outputHash: "sha256:bbbb" }, 4),
      draft({ protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "agentMessage", itemId: "agent-item-1", turnId: "turn-golden-1", textHash: "sha256:cccc" }, 5),
      draft({ protocol: "nexora.public.draft", version: 0, type: "turn", status: "turn.completed", threadId: "thread-golden", turnId: "turn-golden-1" }, 6),
    ];

    const lines = stream.map((item, index) => {
      const event = projectTransportEventToJsonlV1(item, index + 1);
      expect(event).not.toBeNull();
      return encodeJsonlV1Event(event!);
    });
    lines.push(
      encodeJsonlV1Event(
        createJsonlV1Result({ seq: 7, status: "completed", threadId: "thread-golden", turnId: "turn-golden-1" }),
      ),
    );

    const fixture = readFileSync(new URL("../fixtures/jsonl-v1-stream.jsonl", import.meta.url), "utf8")
      .replace(/\r\n/g, "\n")
      .trimEnd();
    expect(lines.join("\n")).toBe(fixture);
  });

  it("matches the full-surface golden stream fixture byte for byte", () => {
    // Covers all seven event types plus the non-happy-path surface the minimal
    // fixture skips: an optional stepId, a non-ok tool_output, a failed turn and
    // result, and the transport-level fault.
    const stream: TransportEvent[] = [
      draft({ protocol: "nexora.public.draft", version: 0, type: "turn", status: "turn.queued", threadId: "thread-full", turnId: "turn-full-1" }, 1),
      draft({ protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "user_message", itemId: "model-item-1", turnId: "turn-full-1" }, 2),
      draft({ protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "assistant_message", itemId: "model-item-2", turnId: "turn-full-1", stepId: "step-1" }, 3),
      draft({ protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "agentMessage", itemId: "agent-item-1", turnId: "turn-full-1", textHash: "sha256:cccc" }, 4),
      draft({ protocol: "nexora.public.draft", version: 0, type: "tool_call", itemId: "model-item-3", callId: "tool-call-1", callIndex: 0, name: "read_file", argumentsHash: "sha256:aaaa" }, 5),
      draft({ protocol: "nexora.public.draft", version: 0, type: "tool_output", itemId: "model-item-4", callId: "tool-call-1", callIndex: 0, status: "error", outputHash: "sha256:bbbb" }, 6),
      draft({ protocol: "nexora.public.draft", version: 0, type: "turn", status: "turn.failed", threadId: "thread-full", turnId: "turn-full-1" }, 7),
    ];

    const lines = stream.map((item, index) => {
      const event = projectTransportEventToJsonlV1(item, index + 1);
      expect(event).not.toBeNull();
      return encodeJsonlV1Event(event!);
    });
    lines.push(
      encodeJsonlV1Event(
        projectTransportEventToJsonlV1(
          { kind: "fault", sequence: 8, code: "backpressure_overflow", resyncRequired: true },
          8,
        )!,
      ),
    );
    lines.push(
      encodeJsonlV1Event(
        createJsonlV1Result({ seq: 9, status: "failed", threadId: "thread-full", turnId: "turn-full-1" }),
      ),
    );

    const fixture = readFileSync(new URL("../fixtures/jsonl-v1-stream-full.jsonl", import.meta.url), "utf8")
      .replace(/\r\n/g, "\n")
      .trimEnd();
    expect(lines.join("\n")).toBe(fixture);
  });

  it("emits only allowlisted fields for every event type", () => {
    const events: PublicDraftEvent[] = [
      { protocol: "nexora.public.draft", version: 0, type: "turn", status: "turn.failed", threadId: "thread-1", turnId: "turn-1" },
      { protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "assistant_message", itemId: "model-item-1", turnId: "turn-1", stepId: "step-1" },
      { protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "agentMessage", itemId: "agent-item-1", turnId: "turn-1", textHash: "sha256:text" },
      { protocol: "nexora.public.draft", version: 0, type: "tool_call", itemId: "model-item-2", callId: "call-1", callIndex: 0, name: "apply_patch", argumentsHash: "sha256:args" },
      { protocol: "nexora.public.draft", version: 0, type: "tool_output", itemId: "model-item-3", callId: "call-1", callIndex: 0, status: "error", outputHash: "sha256:out" },
    ];

    for (const [index, event] of events.entries()) {
      const encoded = projectPublicDraftToJsonlV1(event, index + 1);
      expect(encoded).not.toBeNull();
      const keys = Object.keys(encoded!);
      expect(keys).not.toContain("text");
      expect(keys).not.toContain("output");
      expect(keys).not.toContain("arguments");
      expect(Object.keys(JSON.parse(encodeJsonlV1Event(encoded!)) as object).sort()).toEqual([...keys].sort());
      expect(encoded).toMatchObject({ protocol: jsonlV1Protocol, v: jsonlV1Version, seq: index + 1 });
    }
  });

  it("drops internal shapes that are not part of the v1 allowlist", () => {
    expect(projectPublicDraftToJsonlV1({ protocol: "nexora.public.draft", version: 0, type: "turn", status: "turn.recovered", threadId: "t", turnId: "u" }, 1)).toBeNull();
    expect(projectPublicDraftToJsonlV1({ protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "provider_opaque_payload", itemId: "i", turnId: "u" }, 1)).toBeNull();
    expect(projectPublicDraftToJsonlV1({ protocol: "nexora.public.draft", version: 0, type: "tool_output", itemId: "i", callId: "c", callIndex: 0, status: "mystery", outputHash: "h" }, 1)).toBeNull();
  });

  it("encodes a backpressure fault and a failed result", () => {
    const fault = projectTransportEventToJsonlV1(
      { kind: "fault", sequence: 3, code: "backpressure_overflow", resyncRequired: true },
      4,
    );
    expect(encodeJsonlV1Event(fault!)).toBe(
      '{"protocol":"nexora.jsonl","v":1,"seq":4,"type":"fault","code":"backpressure_overflow","resyncRequired":true}',
    );
    expect(
      encodeJsonlV1Event(createJsonlV1Result({ seq: 5, status: "interrupted", threadId: "thread-1", turnId: "turn-1" })),
    ).toBe('{"protocol":"nexora.jsonl","v":1,"seq":5,"type":"result","status":"interrupted","threadId":"thread-1","turnId":"turn-1"}');
  });

  it("rejects non-positive stream sequences", () => {
    expect(() => createJsonlV1Result({ seq: 0, status: "completed", threadId: "t", turnId: "u" })).toThrow(TypeError);
    expect(() =>
      projectPublicDraftToJsonlV1({ protocol: "nexora.public.draft", version: 0, type: "turn", status: "turn.queued", threadId: "t", turnId: "u" }, -1),
    ).toThrow(TypeError);
  });

  it("ignores started-phase model items so each item appears once", () => {
    const base = { protocol: "nexora.public.draft", version: 0, type: "model_item", itemType: "user_message", itemId: "model-1", turnId: "turn-1" } as const;
    expect(projectPublicDraftToJsonlV1({ ...base, phase: "started" }, 1)).toBeNull();
    expect(projectPublicDraftToJsonlV1({ ...base, phase: "completed" }, 1)).toMatchObject({
      type: "model_item",
      itemType: "user_message",
      itemId: "model-1",
    });
  });

  it("exports only the documented public symbols from the jsonl/v1 entry", async () => {
    const api: Record<string, unknown> = await import("../../src/protocol/jsonl/v1/index.js");
    expect(Object.keys(api).sort()).toEqual([
      "createJsonlV1Result",
      "encodeJsonlV1Event",
      "jsonlV1Protocol",
      "jsonlV1Version",
      "projectPublicDraftToJsonlV1",
      "projectTransportEventToJsonlV1",
    ]);
    expect(api.jsonlV1Protocol).toBe("nexora.jsonl");
    expect(api.jsonlV1Version).toBe(1);
  });
});
