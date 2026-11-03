import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient, type AgentClientOptions } from "../../../src/application/client/agent-client.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { threadId } from "../../../src/domain/model.js";
import type { PublicDraftEvent } from "../../../src/application/projection/public-draft-events.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../../adapters/persistence/test-state-directory-hooks.js";

const THREAD_ID = threadId("thread-client");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-agent-client-"));
  roots.push(root);
  return root;
}

const resolvedModel: ResolvedModel = {
  provider: "scripted",
  model: "client-test",
  capabilities: {
    toolCalls: false,
    parallelToolCalls: false,
    reasoningSummaries: false,
    providerOpaqueState: false,
    structuredOutput: false,
  },
  opaqueStateCompatibilityKey: null,
};

function textProvider(text: string, seen: ModelRequest[] = []): ModelProvider {
  return {
    id: "scripted",
    async resolveModel() {
      return resolvedModel;
    },
    sample(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      seen.push(request);
      const events: ModelStreamEvent[] = [
        { type: "response.started", responseId: "response-1", requestId: "request-1" },
        { type: "output_text.delta", providerItemId: "provider-text-1", delta: text },
        { type: "output_text.done", providerItemId: "provider-text-1", text },
        { type: "response.completed", responseId: "response-1" },
      ];
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

function deltaTextProvider(chunks: readonly string[]): ModelProvider {
  return {
    id: "scripted",
    async resolveModel() {
      return resolvedModel;
    },
    sample(): AsyncIterable<ModelStreamEvent> {
      const text = chunks.join("");
      const events: ModelStreamEvent[] = [
        { type: "response.started", responseId: "response-1", requestId: "request-1" },
        ...chunks.map((delta): ModelStreamEvent => ({ type: "output_text.delta", providerItemId: "provider-text-1", delta })),
        { type: "output_text.done", providerItemId: "provider-text-1", text },
        { type: "response.completed", responseId: "response-1" },
      ];
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

function options(stateRoot: string, provider: ModelProvider): AgentClientOptions {
  return {
    stateRoot,
    threadId: THREAD_ID,
    workspaceRoot: stateRoot,
    provider,
    tools: new ToolRegistry(),
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "client-test",
  };
}

describe("AgentClient", () => {
  it("runs a Turn and emits public draft events", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, textProvider("hello from client")));
    const events: PublicDraftEvent[] = [];
    client.onEvent((event) => events.push(event));
    try {
      const result = await client.runTurn("hi");

      expect(result).toMatchObject({ threadId: THREAD_ID, status: "completed", failure: null });
      expect(events.some((event) => event.type === "turn")).toBe(true);
      expect(events.some((event) => event.type === "model_item")).toBe(true);
      const state = client.snapshot()!;
      expect(state.turns.at(-1)?.status).toBe("completed");
      expect(state.modelItems.some((item) => item.type === "assistant_message")).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("reopens a persisted Thread and appends a second Turn", async () => {
    const stateRoot = tempRoot();
    const first = await AgentClient.open(options(stateRoot, textProvider("one")));
    await first.runTurn("first");
    await first.close();

    const second = await AgentClient.open(options(stateRoot, textProvider("two")));
    try {
      const result = await second.runTurn("second");
      expect(result.status).toBe("completed");
      const state = second.snapshot()!;
      expect(state.turns).toHaveLength(2);
      expect(state.thread.id).toBe(THREAD_ID);
    } finally {
      await second.close();
    }
  }, 30_000);

  it("passes the prompt and persisted history to the provider", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("reply", seen)));
    try {
      await client.runTurn("first prompt");
      await client.runTurn("second prompt");

      expect(seen).toHaveLength(2);
      const secondInput = seen[1]!.input;
      expect(secondInput.some((item) => item.type === "user_message" && "text" in item && item.text === "first prompt")).toBe(true);
      expect(secondInput.some((item) => item.type === "assistant_message" && "text" in item && item.text === "reply")).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("accepts a prompt larger than the previous 16 KiB request budget", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen)));
    try {
      const prompt = "x".repeat(100_000);
      const result = await client.runTurn(prompt);

      expect(result.status).toBe("completed");
      expect(
        seen[0]?.input.some((item) => item.type === "user_message" && item.text === prompt),
      ).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("persists exact usage and the request id on the sampling step", async () => {
    const stateRoot = tempRoot();
    const provider: ModelProvider = {
      id: "scripted",
      async resolveModel() {
        return resolvedModel;
      },
      sample(): AsyncIterable<ModelStreamEvent> {
        const events: ModelStreamEvent[] = [
          { type: "response.started", responseId: "response-1", requestId: "req-usage" },
          { type: "output_text.delta", providerItemId: "provider-text-1", delta: "hi" },
          { type: "output_text.done", providerItemId: "provider-text-1", text: "hi" },
          {
            type: "usage",
            serviceTier: "flex",
            usage: {
              inputTokens: 11,
              outputTokens: 7,
              totalTokens: 18,
              cachedInputTokens: 4,
              reasoningOutputTokens: 3,
            },
          },
          { type: "response.completed", responseId: "response-1" },
        ];
        return {
          async *[Symbol.asyncIterator]() {
            for (const event of events) yield event;
          },
        };
      },
    };
    const expected = {
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      cachedInputTokens: 4,
      reasoningOutputTokens: 3,
      serviceTier: "flex",
    };

    const first = await AgentClient.open(options(stateRoot, provider));
    try {
      await first.runTurn("hi");
      const step = first.snapshot()!.samplingSteps[0]!;
      expect(step.usage).toEqual(expected);
      expect(step.requestId).toBe("req-usage");
    } finally {
      await first.close();
    }

    const reopened = await AgentClient.open(options(stateRoot, textProvider("ok")));
    try {
      const step = reopened.snapshot()!.samplingSteps[0]!;
      expect(step.usage).toEqual(expected);
      expect(step.requestId).toBe("req-usage");
    } finally {
      await reopened.close();
    }
  }, 30_000);

  it("leaves usage null when the provider reports none", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, textProvider("ok")));
    try {
      await client.runTurn("hi");
      expect(client.snapshot()!.samplingSteps[0]!.usage).toBeNull();
    } finally {
      await client.close();
    }
  }, 30_000);

  it("fails a Turn whose structured output does not satisfy the schema", async () => {
    const stateRoot = tempRoot();
    const provider: ModelProvider = {
      ...textProvider("not json"),
      async resolveModel(): Promise<ResolvedModel> {
        return {
          ...resolvedModel,
          capabilities: { ...resolvedModel.capabilities, structuredOutput: true },
        };
      },
    };
    const client = await AgentClient.open({
      ...options(stateRoot, provider),
      outputSchema: {
        type: "object",
        properties: { status: { type: "string" } },
        required: ["status"],
        additionalProperties: false,
      },
    });
    try {
      const result = await client.runTurn("hi");

      expect(result.status).toBe("failed");
      expect(result.failure?.code).toBe("model_output_validation");
      expect(client.snapshot()?.modelItems.some((item) => item.type === "assistant_message")).toBe(false);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("keeps a matching structured answer as the assistant message", async () => {
    const stateRoot = tempRoot();
    const answer = JSON.stringify({ status: "ok" });
    const provider: ModelProvider = {
      ...textProvider(answer),
      async resolveModel(): Promise<ResolvedModel> {
        return {
          ...resolvedModel,
          capabilities: { ...resolvedModel.capabilities, structuredOutput: true },
        };
      },
    };
    const client = await AgentClient.open({
      ...options(stateRoot, provider),
      outputSchema: {
        type: "object",
        properties: { status: { type: "string" } },
        required: ["status"],
        additionalProperties: false,
      },
    });
    try {
      const result = await client.runTurn("hi");

      expect(result.status).toBe("completed");
      const assistant = client.snapshot()?.modelItems.find((item) => item.type === "assistant_message");
      expect(assistant?.type === "assistant_message" ? assistant.text : null).toBe(answer);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("streams advisory text deltas without persisting them", async () => {
    const stateRoot = tempRoot();
    const deltas: string[] = [];
    const client = await AgentClient.open(options(stateRoot, deltaTextProvider(["Hel", "lo ", "world"])));
    const unsubscribe = client.onDelta((delta) => {
      expect(delta.kind).toBe("text");
      deltas.push(delta.delta);
    });
    try {
      const result = await client.runTurn("hi");
      expect(result.status).toBe("completed");
      expect(deltas.join("")).toBe("Hello world");
      const state = client.snapshot()!;
      const assistant = state.modelItems.find((item) => item.type === "assistant_message");
      expect(assistant?.type === "assistant_message" ? assistant.text : null).toBe("Hello world");
      expect(state.agentItems.find((item) => item.type === "agentMessage")?.text).toBe("Hello world");
    } finally {
      unsubscribe();
      await client.close();
    }
  }, 30_000);

  it("ignores delta observers that throw", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, deltaTextProvider(["a", "b"])));
    const unsubscribe = client.onDelta(() => {
      throw new Error("observer failed");
    });
    try {
      const result = await client.runTurn("hi");
      expect(result.status).toBe("completed");
    } finally {
      unsubscribe();
      await client.close();
    }
  }, 30_000);

  it("rejects concurrent Turns and calls after close", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, textProvider("ok")));
    try {
      const running = client.runTurn("first");
      await expect(client.runTurn("second")).rejects.toThrow("active Turn");
      await running;
    } finally {
      await client.close();
    }
    await expect(client.runTurn("after close")).rejects.toThrow("closed");
  }, 30_000);

  it("produces deterministic ids when instanceId is provided", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open({
      ...options(stateRoot, textProvider("ok")),
      instanceId: "fixture01",
    });
    try {
      const result = await client.runTurn("hi");
      expect(result.turnId).toBe("thread-client-turn-fixture0-1");
      const state = client.snapshot()!;
      expect(state.modelItems[0]?.id).toBe("client-test-fixture0-model-item-1");
      expect(state.modelItems[1]?.id).toBe("client-test-fixture0-model-item-2");
    } finally {
      await client.close();
    }
  }, 30_000);

  it("rejects a malformed instanceId", async () => {
    await expect(
      AgentClient.open({ ...options(tempRoot(), textProvider("ok")), instanceId: "short" }),
    ).rejects.toThrow("instanceId must be 8-32 alphanumeric characters");
    await expect(
      AgentClient.open({ ...options(tempRoot(), textProvider("ok")), instanceId: "has-dash-123" }),
    ).rejects.toThrow("instanceId must be 8-32 alphanumeric characters");
  }, 30_000);

  it("rejects a provider whose resolved id disagrees with its own id", async () => {
    const provider: ModelProvider = {
      ...textProvider("ok"),
      id: "scripted",
      async resolveModel(): Promise<ResolvedModel> {
        return { ...resolvedModel, provider: "somebody-else" };
      },
    };

    await expect(AgentClient.open(options(tempRoot(), provider))).rejects.toThrow(
      "Resolved model provider must match the ModelProvider id",
    );
  }, 30_000);

  it("captures the resolved model and configured parameters into the snapshot", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = {
      ...textProvider("ok", seen),
      async resolveModel(): Promise<ResolvedModel> {
        return {
          provider: "scripted",
          model: "client-test",
          capabilities: {
            toolCalls: true,
            parallelToolCalls: true,
            reasoningSummaries: true,
            providerOpaqueState: true,
            structuredOutput: true,
          },
          opaqueStateCompatibilityKey: "scripted:client-test:responses",
        };
      },
    };
    const outputSchema = {
      type: "object",
      properties: { status: { type: "string" } },
      required: ["status"],
      additionalProperties: false,
    } as const;
    const client = await AgentClient.open({
      ...options(stateRoot, provider),
      modelParameters: { temperature: 0.2 },
      outputSchema,
    });
    try {
      expect(client.modelName).toBe("client-test");
      await client.runTurn("hi");

      expect(seen[0]?.snapshot.model).toMatchObject({
        provider: "scripted",
        model: "client-test",
        capabilities: {
          toolCalls: true,
          parallelToolCalls: true,
          reasoningSummaries: true,
          providerOpaqueState: true,
          structuredOutput: true,
        },
        opaqueStateCompatibilityKey: "scripted:client-test:responses",
        parameters: { temperature: 0.2 },
        outputSchema,
      });
    } finally {
      await client.close();
    }
  }, 30_000);
});
