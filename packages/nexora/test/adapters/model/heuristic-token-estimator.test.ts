import { describe, expect, it } from "vitest";

import { HeuristicTokenEstimator } from "../../../src/adapters/model/heuristic-token-estimator.js";
import {
  assistantMessageFixture,
  toolCallFixture,
  toolOutputFixture,
  userMessageFixture,
} from "../../fixtures/model-items.js";

describe("HeuristicTokenEstimator", () => {
  it("estimates by conservative UTF-8 byte groups", () => {
    const estimator = new HeuristicTokenEstimator();

    expect(estimator.estimateText("")).toBe(0);
    expect(estimator.estimateText("abcd")).toBe(1);
    expect(estimator.estimateText("abcde")).toBe(2);
    expect(estimator.estimateText("世界")).toBe(2);
    expect(estimator.estimateText("a".repeat(4_001))).toBe(1_001);
  });

  it("adds fixed per-item framing and tool-call framing", () => {
    const estimator = new HeuristicTokenEstimator({ itemOverheadTokens: 3, toolCallOverheadTokens: 7 });
    const message = userMessageFixture("abcd");
    const call = toolCallFixture("call-1", "read_file", '{"path":"a.txt"}');
    if (call.type !== "tool_call") throw new Error("fixture must be a tool call");

    expect(estimator.estimateItem(message)).toBe(estimator.estimateText("abcd") + 3);
    expect(estimator.estimateItem(call)).toBe(
      estimator.estimateText(call.argumentsJson) + estimator.estimateText(call.name) + 7 + 3,
    );
  });

  it("estimates tool output and opaque payloads from their JSON", () => {
    const estimator = new HeuristicTokenEstimator();
    const output = toolOutputFixture("call-1", { content: "hello 世界" });
    const expectedBody = estimator.estimateText(JSON.stringify({ content: "hello 世界" }));

    expect(output.type).toBe("tool_output");
    expect(estimator.estimateItem(output)).toBe(expectedBody + 4);
  });

  it("sums items monotonically without mutating them", () => {
    const estimator = new HeuristicTokenEstimator();
    const first = userMessageFixture("hello");
    const second = assistantMessageFixture("world");
    const snapshot = structuredClone([first, second]);

    const single = estimator.estimateItems([first]);
    const both = estimator.estimateItems([first, second]);

    expect(single).toBeGreaterThan(0);
    expect(both).toBe(single + estimator.estimateItem(second));
    expect([first, second]).toEqual(snapshot);
    expect(estimator.estimateItems([])).toBe(0);
  });

  it("rejects invalid options", () => {
    expect(() => new HeuristicTokenEstimator({ bytesPerToken: 0 })).toThrow(RangeError);
    expect(() => new HeuristicTokenEstimator({ itemOverheadTokens: -1 })).toThrow(RangeError);
    expect(() => new HeuristicTokenEstimator({ toolCallOverheadTokens: 1.5 })).toThrow(RangeError);
  });
});
