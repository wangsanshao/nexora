import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadConfigFiles } from "../../../src/adapters/config/config-files.js";
import { buildMessagesRequest } from "../../../src/adapters/model/anthropic-messages-model-provider.js";
import { buildChatRequest } from "../../../src/adapters/model/openai-chat-model-provider.js";
import { buildOpenAiResponsesBody } from "../../../src/adapters/model/openai-responses-request.js";
import { createDefaultConfig, resolveConfig } from "../../../src/application/config/resolver.js";
import { reasoningEfforts, reasoningSummaryModes, serviceTiers, textVerbosityLevels } from "../../../src/application/config/schema.js";
import { providerKindCapabilities } from "../../../src/application/model/provider-registry.js";
import { modelItemId } from "../../../src/domain/model.js";
import type { JsonObject } from "../../../src/domain/json-value.js";
import { parseStepSnapshot } from "../../../src/domain/step-snapshot.js";
import { createModelRequest, ModelProviderError, type ModelInputItem } from "../../../src/ports/model-provider.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";
import { createStepSnapshotInput, TEST_STEP_SNAPSHOT_LIMITS } from "../../fixtures/step-snapshot-fixture.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const userMessage: ModelInputItem = { type: "user_message", itemId: modelItemId("user-1"), text: "Fix it" };

function request(parameters: JsonObject, provider = "openai") {
  const source = createStepSnapshotInput({ itemIds: [userMessage.itemId] });
  const snapshot = parseStepSnapshot(
    { ...source, model: { ...source.model, provider, model: "gpt-test", parameters } },
    TEST_STEP_SNAPSHOT_LIMITS,
  );
  return createModelRequest({ snapshot, input: [userMessage], limits: requestFixture().limits });
}

function failureOf(run: () => unknown): ModelProviderError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ModelProviderError);
    return error as ModelProviderError;
  }
  throw new Error("expected a ModelProviderError");
}

describe("Responses request: reasoning, verbosity and service tier", () => {
  it("accepts exactly the configuration vocabulary", () => {
    for (const effort of reasoningEfforts) {
      expect(buildOpenAiResponsesBody(request({ reasoning: { effort } })).reasoning).toMatchObject({ effort });
    }
    for (const summary of reasoningSummaryModes.filter((mode) => mode !== "none")) {
      expect(buildOpenAiResponsesBody(request({ reasoning: { summary } })).reasoning).toEqual({ summary });
    }
    for (const verbosity of textVerbosityLevels) {
      expect(buildOpenAiResponsesBody(request({ text: { verbosity } })).text).toEqual({ verbosity });
    }
    for (const tier of serviceTiers) {
      expect(buildOpenAiResponsesBody(request({ service_tier: tier })).service_tier).toBe(tier);
    }
  });

  it("sends no summary for `none`, and no empty reasoning object", () => {
    const withEffort = buildOpenAiResponsesBody(request({ reasoning: { effort: "high", summary: "none" } }));
    expect(withEffort.reasoning).toEqual({ effort: "high" });
    const only = buildOpenAiResponsesBody(request({ reasoning: { summary: "none" } }));
    expect("reasoning" in only).toBe(false);
  });

  it("omits the fields when nothing is configured", () => {
    const body = buildOpenAiResponsesBody(request({}));
    for (const key of ["reasoning", "text", "service_tier"]) expect(key in body).toBe(false);
  });

  it("rejects an unknown service tier or effort as a non-retryable protocol failure", () => {
    for (const parameters of [{ service_tier: "scale" }, { service_tier: 1 }, { reasoning: { effort: "ludicrous" } }, { reasoning: { summary: "fast" } }]) {
      expect(failureOf(() => buildOpenAiResponsesBody(request(parameters as JsonObject))).failure).toEqual({
        kind: "protocol", code: "invalid_model_parameter", requestId: null,
      });
    }
  });
});

describe("Chat and Messages requests refuse the Responses-only parameters", () => {
  const parameters: readonly JsonObject[] = [
    { reasoning: { effort: "low" } }, { text: { verbosity: "low" } }, { service_tier: "flex" },
  ];

  it("fails instead of dropping the parameter", () => {
    for (const value of parameters) {
      const chat = failureOf(() => buildChatRequest("m", request(value, "vendor"), providerKindCapabilities["openai-chat"]));
      const messages = failureOf(() => buildMessagesRequest("m", request(value, "claude"), providerKindCapabilities["anthropic-messages"]));
      for (const error of [chat, messages]) {
        expect(error.failure).toEqual({ kind: "protocol", code: "unsupported_model_parameter", requestId: null });
      }
    }
  });

  it("still builds with the parameters they do support", () => {
    const value = { temperature: 0.2, top_p: 0.9, max_output_tokens: 64 };
    expect(buildChatRequest("m", request(value, "vendor"), providerKindCapabilities["openai-chat"])).toMatchObject({ temperature: 0.2, max_tokens: 64 });
    expect(buildMessagesRequest("m", request(value, "claude"), providerKindCapabilities["anthropic-messages"])).toMatchObject({ temperature: 0.2, max_tokens: 64 });
  });
});

describe("config.toml to Responses request body", () => {
  function fixture(): { homeDirectory: string; workspaceRoot: string } {
    const root = mkdtempSync(path.join(tmpdir(), "nexora-model-params-"));
    roots.push(root);
    const homeDirectory = path.join(root, "home");
    const workspaceRoot = path.join(root, "workspace");
    mkdirSync(path.join(homeDirectory, ".nexora"), { mode: 0o700, recursive: true });
    mkdirSync(workspaceRoot, { mode: 0o700 });
    return { homeDirectory, workspaceRoot };
  }

  it("turns model_reasoning_effort = \"medium\" into a reasoning field on the wire", () => {
    const options = fixture();
    writeFileSync(
      path.join(options.homeDirectory, ".nexora", "config.toml"),
      [
        'model_reasoning_effort = "medium"',
        'model_reasoning_summary = "detailed"',
        'model_verbosity = "low"',
        'service_tier = "flex"',
        "model_auto_compact_token_limit = 64000",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    const loaded = loadConfigFiles(options);
    const resolved = resolveConfig({
      defaults: createDefaultConfig({ stateDir: path.join(options.homeDirectory, "state") }),
      ...(loaded.user === undefined ? {} : { user: loaded.user }),
    });
    expect(resolved.config.contextBudget.compactAtTokens).toBe(64_000);

    const body = buildOpenAiResponsesBody(request(resolved.config.modelParameters as unknown as JsonObject));
    expect(body.reasoning).toEqual({ effort: "medium", summary: "detailed" });
    expect(body.text).toEqual({ verbosity: "low" });
    expect(body.service_tier).toBe("flex");
  });

  it("defaults the summary to auto when only the effort is configured", () => {
    const options = fixture();
    writeFileSync(path.join(options.homeDirectory, ".nexora", "config.toml"), 'model_reasoning_effort = "medium"\n', { mode: 0o600 });
    const loaded = loadConfigFiles(options);
    const resolved = resolveConfig({
      defaults: createDefaultConfig({ stateDir: path.join(options.homeDirectory, "state") }),
      ...(loaded.user === undefined ? {} : { user: loaded.user }),
    });
    expect(buildOpenAiResponsesBody(request(resolved.config.modelParameters as unknown as JsonObject)).reasoning)
      .toEqual({ effort: "medium", summary: "auto" });
  });
});
