import { describe, expect, it } from "vitest";

import { deriveOpenAiRawLimits } from "../../../src/adapters/model/openai-responses-raw-limits.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

const realLimits = requestFixture().limits;

describe("raw stream budget", () => {
  it("keeps a usable floor and scales with the neutral limits", () => {
    const small = deriveOpenAiRawLimits({ ...realLimits, maxTextBytes: 1, maxReasoningSummaryBytes: 1, maxToolArgumentsBytes: 1, maxOpaqueStateItems: 0 });
    expect(small.maxEventBytes).toBe(64 * 1024);
    expect(small.maxEvents).toBe(Math.min(realLimits.maxEvents * 8 + 64, Number.MAX_SAFE_INTEGER));
    expect(small.maxTotalBytes).toBe(Math.min(realLimits.maxResponseBytes * 4 + 64 * 1024, Number.MAX_SAFE_INTEGER));

    const large = deriveOpenAiRawLimits({ ...realLimits, maxTextBytes: 256 * 1024 });
    expect(large.maxEventBytes).toBeGreaterThan(small.maxEventBytes);
    expect(Object.isFrozen(large)).toBe(true);
  });

  it("clamps the event budget to the fixed ceiling", () => {
    const huge = deriveOpenAiRawLimits({
      ...realLimits,
      maxTextBytes: 8 * 1024 * 1024,
      maxOpaqueStateItems: 1024,
      maxOpaqueStateBytes: 64 * 1024,
    });
    expect(huge.maxEventBytes).toBe(32 * 1024 * 1024);
  });
});
