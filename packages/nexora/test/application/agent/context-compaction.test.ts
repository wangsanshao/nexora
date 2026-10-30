import { describe, expect, it } from "vitest";

import { planContextCompaction } from "../../../src/application/agent/context-compaction.js";
import type { ModelItem } from "../../../src/domain/model.js";
import type { TokenEstimator } from "../../../src/ports/token-estimator.js";
import {
  assistantMessageFixture,
  toolCallFixture,
  toolOutputFixture,
  userMessageFixture,
} from "../../fixtures/model-items.js";

/** One token per item keeps the planning assertions about structure, not text size. */
const unitEstimator: TokenEstimator = {
  estimateText: () => 0,
  estimateItem: () => 1,
  estimateItems: (items) => items.length,
};

function ids(items: readonly ModelItem[]): readonly string[] {
  return items.map((item) => item.id);
}

describe("planContextCompaction", () => {
  it("drops the oldest items beyond the target while keeping the newest", () => {
    const items = [
      userMessageFixture("one"),
      assistantMessageFixture("two"),
      userMessageFixture("three"),
      assistantMessageFixture("four"),
      userMessageFixture("five"),
    ];

    const plan = planContextCompaction({ items, targetTokens: 2, estimator: unitEstimator, keepLatestItems: 2 });

    expect(plan).not.toBeNull();
    expect(plan!.retainedItemIds).toEqual(ids(items.slice(3)));
    expect(plan!.droppedItemIds).toEqual(ids(items.slice(0, 3)));
    expect(plan!.estimatedTokens).toBe(2);
    expect(plan!.strategy).toBe("drop_oldest");
  });

  it("keeps a tool call whenever its output is retained", () => {
    const first = userMessageFixture("one");
    const call = toolCallFixture("call-1", "read_file", '{"path":"a.txt"}');
    const output = toolOutputFixture("call-1", { content: "hello" });
    const last = userMessageFixture("two");
    const items = [first, call, output, last];

    const plan = planContextCompaction({ items, targetTokens: 3, estimator: unitEstimator, keepLatestItems: 1 });

    expect(plan?.retainedItemIds).toEqual(ids([call, output, last]));
    expect(plan?.droppedItemIds).toEqual([first.id]);
    expect(plan?.estimatedTokens).toBe(3);
  });

  it("keeps required items even when they fall outside the newest window", () => {
    const items = [
      userMessageFixture("one"),
      userMessageFixture("two"),
      userMessageFixture("three"),
      userMessageFixture("four"),
    ];

    const plan = planContextCompaction({
      items,
      targetTokens: 1,
      estimator: unitEstimator,
      keepLatestItems: 1,
      requiredItemIds: [items[1]!.id],
    });

    expect(plan?.retainedItemIds).toEqual([items[1]!.id, items[3]!.id]);
    expect(plan?.droppedItemIds).toEqual([items[0]!.id, items[2]!.id]);
    expect(plan?.estimatedTokens).toBe(2);
  });

  it("returns null when nothing can be dropped", () => {
    const single = [userMessageFixture("only")];
    expect(planContextCompaction({ items: single, targetTokens: 1, estimator: unitEstimator })).toBeNull();
    expect(planContextCompaction({ items: [], targetTokens: 1, estimator: unitEstimator })).toBeNull();

    const items = [userMessageFixture("one"), userMessageFixture("two")];
    expect(planContextCompaction({ items, targetTokens: 10, estimator: unitEstimator })).toBeNull();
  });

  it("always retains at least the newest item even when it exceeds the target", () => {
    const items = [userMessageFixture("one"), assistantMessageFixture("two")];

    const plan = planContextCompaction({ items, targetTokens: 0, estimator: unitEstimator, keepLatestItems: 0 });

    expect(plan?.retainedItemIds).toEqual([items[1]!.id]);
    expect(plan?.droppedItemIds).toEqual([items[0]!.id]);
  });

  it("rejects invalid targets and retention counts", () => {
    const items = [userMessageFixture("one")];
    expect(() => planContextCompaction({ items, targetTokens: -1, estimator: unitEstimator })).toThrow(RangeError);
    expect(() => planContextCompaction({ items, targetTokens: 1, estimator: unitEstimator, keepLatestItems: -1 })).toThrow(RangeError);
  });
});
