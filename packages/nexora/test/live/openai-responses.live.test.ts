import { describe, expect, it } from "vitest";

import { OpenAiResponsesHttpTransport } from "../../src/adapters/model/openai-responses-http-transport.js";
import { OpenAiResponsesModelProvider } from "../../src/adapters/model/openai-responses-model-provider.js";
import { collectCompletedModelResponse } from "../../src/application/agent/model-response-collector.js";
import { modelItemId } from "../../src/domain/model.js";
import { parseStepSnapshot } from "../../src/domain/step-snapshot.js";
import { createModelRequest } from "../../src/ports/model-provider.js";
import {
  createStepSnapshotInput,
  TEST_STEP_SNAPSHOT_LIMITS,
} from "../fixtures/step-snapshot-fixture.js";
import { requestFixture } from "../application/agent/model-response-collector-fixture.js";

/**
 * Two variables are required: one enables the check, the other confirms that
 * prompt text leaves the machine. A stray `OPENAI_API_KEY` in a developer shell
 * must never be enough to spend money.
 */
const enabled =
  process.env.NEXORA_LIVE_OPENAI === "1" &&
  process.env.NEXORA_LIVE_OPENAI_CONFIRM === "outbound" &&
  (process.env.OPENAI_API_KEY ?? "").length > 0;

const model = process.env.NEXORA_LIVE_OPENAI_MODEL ?? "gpt-4.1-mini";
const baseUrl = process.env.NEXORA_LIVE_OPENAI_BASE_URL ?? "https://api.openai.com/v1";

describe.skipIf(!enabled)("live OpenAI Responses smoke", () => {
  it("completes one minimal, tool-free response", async () => {
    const base = requestFixture();
    const source = createStepSnapshotInput({ itemIds: [modelItemId("user-1")] });
    const request = createModelRequest({
      ...base,
      snapshot: parseStepSnapshot(
        {
          ...source,
          model: {
            ...source.model,
            provider: "openai",
            model,
            capabilities: {
              toolCalls: true,
              parallelToolCalls: true,
              reasoningSummaries: true,
              providerOpaqueState: false,
              structuredOutput: false,
            },
            opaqueStateCompatibilityKey: null,
            parameters: { max_output_tokens: 16 },
          },
          tools: { ...source.tools, entries: [], visibleSpecs: [] },
        },
        TEST_STEP_SNAPSHOT_LIMITS,
      ),
    });
    const provider = new OpenAiResponsesModelProvider({
      model,
      capabilities: { providerOpaqueState: false, structuredOutput: false },
      client: new OpenAiResponsesHttpTransport({
        baseUrl,
        apiKey: () => process.env.OPENAI_API_KEY ?? "",
      }),
    });

    const response = await collectCompletedModelResponse({
      provider,
      request,
      signal: AbortSignal.timeout(50_000),
    });

    expect(response.responseId.length).toBeGreaterThan(0);
    expect(response.requestId).not.toBeNull();
    expect(response.textItems.map((item) => item.text).join("").trim().length).toBeGreaterThan(0);
    if (response.usage !== null) {
      expect(response.usage.totalTokens).toBe(
        response.usage.inputTokens + response.usage.outputTokens,
      );
    }
  });
});
