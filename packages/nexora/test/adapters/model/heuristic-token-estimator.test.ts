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
    expect(estimator.estimateText("abc")).toBe(1);
    expect(estimator.estimateText("abcd")).toBe(2);
    expect(estimator.estimateText("世界")).toBe(2);
    expect(estimator.estimateText("a".repeat(4_001))).toBe(1_334);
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

  it("adds a fixed conservative image allowance independent of artifact bytes", () => {
    const estimator = new HeuristicTokenEstimator();
    const message = userMessageFixture("look");
    if (message.type !== "user_message") throw new Error("expected user message");
    const image = { mediaType: "image/png" as const, width: 1, height: 1, detail: "low" as const, artifact: { schemaVersion: 1 as const, artifactId: `sha256:${"a".repeat(64)}` as const, threadId: message.threadId, relativePath: "unused", hash: `sha256:${"a".repeat(64)}` as const, sizeBytes: 1 } };
    const baseline = estimator.estimateItem(message);
    expect(estimator.estimateItem({ ...message, images: [image] })).toBe(baseline + 1024);
    expect(estimator.estimateItem({ ...message, images: [image, { ...image, artifact: { ...image.artifact, sizeBytes: 524288 } }] })).toBe(baseline + 2048);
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

  it("estimates fragments like conversation text plus per-item framing", () => {
    const estimator = new HeuristicTokenEstimator({ bytesPerToken: 4, itemOverheadTokens: 3 });
    expect(estimator.estimateFragments([])).toBe(0);
    expect(estimator.estimateFragments([{ content: "abcdefgh" }])).toBe(estimator.estimateText("abcdefgh") + 3);
    expect(estimator.estimateFragments([{ content: "abcd" }, { content: "世界" }]))
      .toBe(estimator.estimateText("abcd") + estimator.estimateText("世界") + 6);
  });

  it("estimates tool specs from name, description and the serialized schema", () => {
    const estimator = new HeuristicTokenEstimator();
    const schema = { type: "object", properties: { path: { type: "string" } } };
    const one = estimator.estimateToolSpecs([{ name: "read_file", description: "Read a file", inputSchema: schema }]);
    expect(one).toBeGreaterThanOrEqual(
      estimator.estimateText("read_file") + estimator.estimateText("Read a file") + estimator.estimateText(JSON.stringify(schema)),
    );
    expect(estimator.estimateToolSpecs([])).toBe(0);
    const bigger = estimator.estimateToolSpecs([{ name: "read_file", description: "Read a file", inputSchema: { ...schema, description: "x".repeat(3_000) } }]);
    expect(bigger).toBeGreaterThan(one + 900);
    expect(estimator.estimateToolSpecs([
      { name: "a", description: "", inputSchema: {} },
      { name: "b", description: "", inputSchema: {} },
    ])).toBe(2 * estimator.estimateToolSpecs([{ name: "a", description: "", inputSchema: {} }]));
  });
});
