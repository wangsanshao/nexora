import { describe, expect, it } from "vitest";

import { normalizeSearchOptions, searchThreadState } from "../../../src/application/projection/thread-search.js";
import {
  modelItemId,
  samplingStepId,
  threadId,
  turnId,
  type ModelItem,
  type ThreadState,
} from "../../../src/domain/model.js";
import {
  assistantMessageFixture,
  toolCallFixture,
  toolOutputFixture,
  userMessageFixture,
} from "../../fixtures/model-items.js";

function stateWith(items: readonly ModelItem[]): ThreadState {
  return { modelItems: items } as unknown as ThreadState;
}

function opaqueItem(): ModelItem {
  return {
    type: "provider_opaque_state",
    id: modelItemId("opaque-1"),
    threadId: threadId("thread-1"),
    turnId: turnId("turn-1"),
    stepId: samplingStepId("step-1"),
    appendedRecordSequence: 9,
    providerItemId: "provider-item-1",
    provider: "test",
    compatibilityKey: "compat",
    payloadVersion: 1,
    payload: { secret: "needle-in-opaque" },
  };
}

describe("searchThreadState", () => {
  it("matches text and tool names case-insensitively", () => {
    const items = [
      userMessageFixture("Hello World"),
      assistantMessageFixture("say hello back"),
      toolCallFixture("call-1", "read_file", '{"path":"a.txt"}'),
    ];

    const matches = searchThreadState(stateWith(items), "HELLO", 10);

    expect(matches.map((match) => match.itemType)).toEqual(["user_message", "assistant_message"]);
    expect(matches[0]).toMatchObject({ itemId: items[0]!.id, turnId: items[0]!.turnId, snippet: "Hello World" });
  });

  it("matches tool names but never tool outputs or opaque payloads", () => {
    const items = [
      toolCallFixture("call-1", "read_file", '{"path":"needle.txt"}'),
      toolOutputFixture("call-1", { content: "needle" }),
      opaqueItem(),
    ];

    const byName = searchThreadState(stateWith(items), "read_file", 10);
    expect(byName).toHaveLength(1);
    expect(byName[0]?.itemType).toBe("tool_call");

    expect(searchThreadState(stateWith(items), "needle", 10)).toEqual([]);
  });

  it("windows long snippets and strips control characters", () => {
    const longText = `${"a".repeat(100)}needle${"b".repeat(100)}\u0007`;
    const matches = searchThreadState(stateWith([userMessageFixture(longText)]), "needle", 5);

    expect(matches).toHaveLength(1);
    expect(matches[0]!.snippet.startsWith("…")).toBe(true);
    expect(matches[0]!.snippet.endsWith("…")).toBe(true);
    expect(matches[0]!.snippet).toContain("needle");
    expect(matches[0]!.snippet).not.toContain("\u0007");
  });

  it("bounds matches per thread", () => {
    const items = [userMessageFixture("hit"), userMessageFixture("hit"), userMessageFixture("hit")];
    expect(searchThreadState(stateWith(items), "hit", 2)).toHaveLength(2);
  });
});

describe("normalizeSearchOptions", () => {
  it("applies defaults and rejects invalid bounds", () => {
    expect(normalizeSearchOptions({ query: "hello" })).toEqual({
      query: "hello",
      limit: 20,
      maxMatchesPerThread: 5,
    });
    expect(() => normalizeSearchOptions({ query: "" })).toThrow(RangeError);
    expect(() => normalizeSearchOptions({ query: "x".repeat(257) })).toThrow(RangeError);
    expect(() => normalizeSearchOptions({ query: "hello", limit: 0 })).toThrow(RangeError);
    expect(() => normalizeSearchOptions({ query: "hello", limit: 101 })).toThrow(RangeError);
    expect(() => normalizeSearchOptions({ query: "hello", maxMatchesPerThread: 21 })).toThrow(RangeError);
  });
});
