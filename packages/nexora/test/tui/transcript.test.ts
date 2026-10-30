import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient, type AgentClientOptions } from "../../src/application/client/agent-client.js";
import { createFakeReadFileTool } from "../../src/application/tools/fake-tools.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { threadId, type ThreadState } from "../../src/domain/model.js";
import { buildTranscript } from "../../src/tui/transcript.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-tui-transcript-"));
  roots.push(root);
  return root;
}

const resolvedModel: ResolvedModel = {
  provider: "scripted",
  model: "tui-transcript",
  capabilities: {
    toolCalls: true,
    parallelToolCalls: false,
    reasoningSummaries: false,
    providerOpaqueState: false,
    structuredOutput: false,
  },
  opaqueStateCompatibilityKey: null,
};

function toolCallProvider(): ModelProvider {
  let call = 0;
  return {
    id: "scripted",
    async resolveModel() {
      return resolvedModel;
    },
    sample(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      call += 1;
      const events: ModelStreamEvent[] = call === 1
        ? [
            { type: "response.started", responseId: "response-1", requestId: "request-1" },
            { type: "tool_call.started", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "read_file" },
            { type: "tool_call.done", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "read_file", argumentsJson: '{"path":"prompt.txt"}' },
            { type: "response.completed", responseId: "response-1" },
          ]
        : [
            { type: "response.started", responseId: "response-2", requestId: "request-2" },
            { type: "output_text.done", providerItemId: "text-1", text: "final answer" },
            { type: "response.completed", responseId: "response-2" },
          ];
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

function options(stateRoot: string): AgentClientOptions {
  const tools = new ToolRegistry();
  tools.register(createFakeReadFileTool({ files: { "prompt.txt": "hello from file" } }));
  return {
    stateRoot,
    threadId: threadId("thread-tui-transcript"),
    workspaceRoot: stateRoot,
    provider: toolCallProvider(),
    tools,
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "tui-transcript",
  };
}

async function completedTurnState(): Promise<ThreadState> {
  const client = await AgentClient.open(options(tempRoot()));
  try {
    const result = await client.runTurn("read the prompt");
    expect(result.status).toBe("completed");
    return client.snapshot()!;
  } finally {
    await client.close();
  }
}

describe("buildTranscript", () => {
  it("returns no entries for a Thread without state", () => {
    expect(buildTranscript(null)).toEqual([]);
  });

  it("orders transcript entries by appended record sequence", async () => {
    const state = await completedTurnState();
    const entries = buildTranscript(state);

    expect(entries.map((entry) => entry.kind)).toEqual(["user", "tool_call", "tool_output", "agent"]);
    expect(entries[0]?.text).toBe("read the prompt");
    expect(entries[1]).toMatchObject({ kind: "tool_call", title: "read_file" });
    expect(entries[1]?.details).toBeUndefined();
    expect(entries[2]).toMatchObject({ kind: "tool_output", title: "ok" });
    expect(entries[3]?.text).toBe("final answer");
  }, 30_000);

  it("truncates long text and keeps the newest entries", async () => {
    const state = await completedTurnState();

    const truncated = buildTranscript(state, { maxTextChars: 4 });
    expect(truncated[0]?.text).toBe("read…");

    const newest = buildTranscript(state, { maxEntries: 2 });
    expect(newest.map((entry) => entry.kind)).toEqual(["tool_output", "agent"]);
  }, 30_000);
});
