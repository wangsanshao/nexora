import { describe, expect, it } from "vitest";

import { planContextCompaction } from "../../../src/application/agent/context-compaction.js";
import type { ModelItem } from "../../../src/domain/model.js";
import { imageInputLimits, type ImageInputBudget } from "../../../src/domain/image-input.js";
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
  estimateFragments: () => 0,
  estimateToolSpecs: () => 0,
};

function ids(items: readonly ModelItem[]): readonly string[] {
  return items.map((item) => item.id);
}

function imageMessage(text: string, sizeBytes = 69): ModelItem {
  const item = userMessageFixture(text);
  if (item.type !== "user_message") throw new Error("Expected user fixture");
  const hash = `sha256:${"a".repeat(64)}` as const;
  return { ...item, images: [{
    mediaType: "image/png", width: 1, height: 1, detail: "low",
    artifact: { schemaVersion: 1, artifactId: hash, hash, threadId: item.threadId, sizeBytes,
      relativePath: `threads/thread-1/artifacts/sha256/aa/${"a".repeat(64)}.bin` },
  }] };
}

const imageBudget: ImageInputBudget = { ...imageInputLimits, maxImages: 1, maxImageStringBytes: 1_048_576 };

describe("planContextCompaction", () => {
  it("lets hard image budgets override newest retention without dropping current images", () => {
    const old = imageMessage("old");
    const current = imageMessage("current");
    const items = [old, current, assistantMessageFixture("reply")];
    const plan = planContextCompaction({ items, targetTokens: 10, estimator: unitEstimator,
      keepLatestItems: 3, requiredItemIds: [current.id], imageBudget });
    expect(plan?.retainedItemIds).toEqual(ids(items.slice(1)));
    expect(plan?.droppedItemIds).toEqual([old.id]);
  });

  it("refuses an over-budget required image instead of silently dropping it", () => {
    const required = imageMessage("current", 100);
    expect(() => planContextCompaction({ items: [imageMessage("old"), required], targetTokens: 10,
      estimator: unitEstimator, requiredItemIds: [required.id], imageBudget: { ...imageBudget, maxImageBytes: 99 },
    })).toThrow("image_request_limits_exceeded");
  });

  it("fails explicitly rather than returning an empty retained window", () => {
    expect(() => planContextCompaction({ items: [userMessageFixture("old"), imageMessage("latest", 100)],
      targetTokens: 10, estimator: unitEstimator, imageBudget: { ...imageBudget, maxImageBytes: 99 },
    })).toThrow("image_request_limits_exceeded");
  });

  it("retains a required tool output together with its call outside the newest window", () => {
    const call = toolCallFixture("required", "read_file", "{}");
    const output = toolOutputFixture("required", "ok");
    const last = assistantMessageFixture("reply");
    const plan = planContextCompaction({ items: [userMessageFixture("old"), call, output, last],
      targetTokens: 1, estimator: unitEstimator, keepLatestItems: 1, requiredItemIds: [output.id] });
    expect(plan?.retainedItemIds).toEqual(ids([call, output, last]));
    expect(plan?.estimatedTokens).toBe(3);
  });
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

  it("caps the retained window by item count even when tokens still fit", () => {
    const items = Array.from({ length: 10 }, (_, index) => assistantMessageFixture(`reply-${index}`));
    const plan = planContextCompaction({
      items,
      targetTokens: 100,
      estimator: unitEstimator,
      keepLatestItems: 2,
      maxRetainedItems: 4,
    });

    expect(plan).not.toBeNull();
    expect(plan!.retainedItemIds).toEqual(ids(items.slice(6)));
    expect(plan!.droppedItemIds).toEqual(ids(items.slice(0, 6)));
    expect(plan!.estimatedTokens).toBe(4);
    expect(plan!.strategy).toBe("drop_oldest");
  });

  it("lets required items exceed the item cap, since the cap is a soft ceiling", () => {
    const required = userMessageFixture("required");
    const items = [required, ...Array.from({ length: 6 }, (_, index) => assistantMessageFixture(`reply-${index}`))];
    const plan = planContextCompaction({
      items,
      targetTokens: 100,
      estimator: unitEstimator,
      keepLatestItems: 2,
      maxRetainedItems: 3,
      requiredItemIds: [required.id],
    });

    // The required item is retained first, then the two newest assistants.
    expect(plan?.retainedItemIds).toEqual([required.id, ...ids(items.slice(-2))]);
    expect(plan?.droppedItemIds).toEqual(ids(items.slice(1, -2)));
  });

  it("rejects an invalid maxRetainedItems", () => {
    const items = [userMessageFixture("one")];
    expect(() =>
      planContextCompaction({ items, targetTokens: 10, estimator: unitEstimator, maxRetainedItems: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      planContextCompaction({ items, targetTokens: 10, estimator: unitEstimator, maxRetainedItems: -1 }),
    ).toThrow(RangeError);
  });

  it("rejects invalid targets and retention counts", () => {
    const items = [userMessageFixture("one")];
    expect(() => planContextCompaction({ items, targetTokens: -1, estimator: unitEstimator })).toThrow(RangeError);
    expect(() => planContextCompaction({ items, targetTokens: 1, estimator: unitEstimator, keepLatestItems: -1 })).toThrow(RangeError);
  });
});
