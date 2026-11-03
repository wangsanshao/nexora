import { describe, expect, it } from "vitest";

import {
  deriveOpenAiRawLimits,
  readSseEvents,
  type OpenAiRawLimits,
  type SseReadResult,
} from "../../../src/adapters/model/openai-responses-sse.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

const baseLimits = deriveOpenAiRawLimits(requestFixture().limits);

async function collect(
  chunks: readonly (string | Uint8Array)[],
  overrides: Partial<OpenAiRawLimits> = {},
): Promise<SseReadResult[]> {
  const limits: OpenAiRawLimits = { ...baseLimits, ...overrides };
  const stream = (async function* () {
    for (const chunk of chunks) {
      yield typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    }
  })();
  const results: SseReadResult[] = [];
  for await (const result of readSseEvents(stream, limits)) results.push(result);
  return results;
}

function dataPayloads(results: readonly SseReadResult[]): string[] {
  return results.flatMap((result) => (result.kind === "event" ? [result.frame.data] : []));
}

describe("deriveOpenAiRawLimits", () => {
  it("keeps a usable floor and scales with the neutral limits", () => {
    expect(baseLimits.maxFrameBytes).toBe(64 * 1024);
    expect(baseLimits.maxTotalBytes).toBeGreaterThan(baseLimits.maxFrameBytes);
    expect(baseLimits.maxEvents).toBe(requestFixture().limits.maxEvents * 8 + 64);
  });

  it("clamps the derived frame budget to the fixed ceiling", () => {
    const limits = requestFixture().limits;
    const derived = deriveOpenAiRawLimits({
      ...limits,
      maxOpaqueStateItems: 1_024,
      maxOpaqueStateBytes: 1_048_576,
    });
    expect(derived.maxFrameBytes).toBe(32 * 1024 * 1024);
  });
});

describe("readSseEvents", () => {
  it("parses LF-delimited frames", async () => {
    const results = await collect(['data: {"type":"a"}\n\n', 'data: {"type":"b"}\n\n']);

    expect(results).toEqual([
      { kind: "event", frame: { type: null, data: '{"type":"a"}', id: null } },
      { kind: "event", frame: { type: null, data: '{"type":"b"}', id: null } },
    ]);
  });

  it("normalizes CRLF and bare CR terminators", async () => {
    const results = await collect(['data: one\r\n\r\n', "data: two\r\r"]);

    expect(dataPayloads(results)).toEqual(["one", "two"]);
  });

  it("holds a lone carriage return across a chunk boundary", async () => {
    const results = await collect(["data: one\r", "\r", "data: two\n", "\n"]);

    expect(dataPayloads(results)).toEqual(["one", "two"]);
  });

  it("treats a CRLF pair split across chunks as one terminator", async () => {
    const results = await collect(["data: one\r", "\n\r\n"]);

    expect(dataPayloads(results)).toEqual(["one"]);
  });

  it("decodes multi-byte characters split across chunks", async () => {
    const payload = Buffer.from('data: "你好😀"\n\n', "utf8");
    const splitAt = payload.indexOf(Buffer.from("你", "utf8")) + 1;
    const results = await collect([payload.subarray(0, splitAt), payload.subarray(splitAt)]);

    expect(dataPayloads(results)).toEqual(['"你好😀"']);
  });

  it("joins multi-line data with newlines", async () => {
    const results = await collect(['data: {"type":\ndata: "a"}\n\n']);

    expect(dataPayloads(results)).toEqual(['{"type":\n"a"}']);
  });

  it("ignores comments, unknown fields and empty frames", async () => {
    const results = await collect([": ping\n\n", "retry: 5000\n\n", "data: kept\n\n"]);

    expect(dataPayloads(results)).toEqual(["kept"]);
  });

  it("captures event and id fields without using them for semantics", async () => {
    const results = await collect(["event: message\nid: 42\ndata: x\n\n"]);

    expect(results).toEqual([{ kind: "event", frame: { type: "message", data: "x", id: "42" } }]);
  });

  it("stops at the done sentinel", async () => {
    const results = await collect(["data: [DONE]\n\n", "data: ignored\n\n"]);

    expect(results).toEqual([{ kind: "done" }]);
  });

  it("accepts a frame exactly at the byte cap and rejects one byte more", async () => {
    const prefix = "data: ";
    const atCap = `${prefix}${"a".repeat(baseLimits.maxFrameBytes - prefix.length)}\n\n`;
    const overCap = `${prefix}${"a".repeat(baseLimits.maxFrameBytes - prefix.length + 1)}\n\n`;

    expect(await collect([atCap])).toEqual([
      {
        kind: "event",
        frame: { type: null, data: "a".repeat(baseLimits.maxFrameBytes - prefix.length), id: null },
      },
    ]);
    expect(await collect([overCap])).toEqual([{ kind: "frame_too_large" }]);
  });

  it("reports the total byte cap", async () => {
    const results = await collect(["a".repeat(baseLimits.maxTotalBytes + 1)]);

    expect(results).toEqual([{ kind: "total_bytes_exceeded" }]);
  });

  it("reports the event count cap", async () => {
    const frames = Array.from({ length: baseLimits.maxEvents + 1 }, () => "data: x\n\n").join("");
    const results = await collect([frames]);

    expect(results.at(-1)).toEqual({ kind: "event_limit_exceeded" });
    expect(results.filter((result) => result.kind === "event")).toHaveLength(baseLimits.maxEvents);
  });

  it("rejects invalid UTF-8 instead of replacing it", async () => {
    const results = await collect([Buffer.from([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xff, 0x0a, 0x0a])]);

    expect(results).toEqual([{ kind: "invalid_utf8" }]);
  });

  it("rejects lines containing a NUL byte", async () => {
    const results = await collect(["data: a\u0000b\n\n"]);

    expect(results).toEqual([{ kind: "invalid_line" }]);
  });

  it("discards a trailing frame that never reached a blank line", async () => {
    const results = await collect(["data: complete\n\n", "data: truncated"]);

    expect(dataPayloads(results)).toEqual(["complete"]);
  });
});
