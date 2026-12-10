import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient, type AgentClientOptions } from "../../src/application/client/agent-client.js";
import { createFakeReadFileTool } from "../../src/application/tools/fake-tools.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { threadId, type ThreadState } from "../../src/domain/model.js";
import { buildTranscript, toolStatusSymbol, toolVerb } from "../../src/tui/transcript.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { JPEG_IMAGE, PNG_IMAGE, WEBP_IMAGE } from "../fixtures/image-input-fixture.js";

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
    imageInput: false,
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

    expect(entries.map((entry) => entry.kind)).toEqual(["user", "tool_call", "agent"]);
    expect(entries[0]?.text).toBe("read the prompt");
    expect(entries[1]).toMatchObject({ kind: "tool_call", title: "read_file", status: "ok", summary: "prompt.txt" });
    expect(entries[1]?.details).toBeUndefined();
    expect(entries[1]?.outputLines).toEqual(["hello from file"]);
    expect(entries[2]?.text).toBe("final answer");
  }, 30_000);

  it.each([
    { prompt: "", images: [PNG_IMAGE], placeholder: "[1 image attached]" },
    { prompt: "compare attachments", images: [PNG_IMAGE, JPEG_IMAGE, WEBP_IMAGE], placeholder: "[3 images attached]" },
  ])("renders $placeholder without exposing image payloads or artifact metadata", async ({ prompt, images, placeholder }) => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open({
      ...options(stateRoot),
      provider: {
        ...toolCallProvider(),
        async resolveModel() {
          return { ...resolvedModel, capabilities: { ...resolvedModel.capabilities, imageInput: true } };
        },
      },
    });
    try {
      expect((await client.runTurn(prompt, { images: images.map((content) => ({ content })) })).status).toBe("completed");
      const state = client.snapshot()!;
      const entries = buildTranscript(state);
      expect(entries.map((entry) => entry.kind)).toEqual(["user", "tool_call", "agent"]);
      expect(entries[0]).toEqual({ id: state.modelItems[0]!.id, kind: "user", title: "user", text: prompt, details: [placeholder] });
      const serialized = JSON.stringify(entries);
      expect(serialized).not.toContain(stateRoot);
      expect(serialized).not.toMatch(/"(?:images|artifact|relativePath|mediaType|base64)"/);
      for (const image of images) expect(serialized).not.toContain(image.toString("base64"));
      for (const reference of state.artifactReferences) {
        expect(serialized).not.toContain(reference.hash);
        expect(serialized).not.toContain(reference.relativePath);
      }
    } finally {
      await client.close();
    }
  }, 30_000);

  it("truncates long text keeping the newest characters and the newest entries", async () => {
    const state = await completedTurnState();

    // Character truncation keeps the tail (the newest content), marking the
    // dropped head with a leading ellipsis, so a long reply never loses its
    // conclusion ("bottom cut off" symptom).
    const truncated = buildTranscript(state, { maxTextChars: 4 });
    expect(truncated[0]?.text).toBe("…ompt");

    const newest = buildTranscript(state, { maxEntries: 2 });
    expect(newest.map((entry) => entry.kind)).toEqual(["tool_call", "agent"]);
  }, 30_000);
});

describe("tool status glyphs and verbs", () => {
  it("maps each paired status to its glyph", () => {
    expect(toolStatusSymbol("ok")).toBe("✓");
    expect(toolStatusSymbol("error")).toBe("✗");
    expect(toolStatusSymbol("cancelled")).toBe("⊘");
    expect(toolStatusSymbol("denied")).toBe("⊘");
    expect(toolStatusSymbol("uncertain")).toBe("⊘");
    expect(toolStatusSymbol("unknown_tool")).toBe("?");
    expect(toolStatusSymbol(undefined)).toBe("◌");
  });

  it("chooses Called/Calling, or Ran/Running for command tools", () => {
    expect(toolVerb(undefined, false)).toBe("Calling");
    expect(toolVerb("ok", false)).toBe("Called");
    expect(toolVerb(undefined, true)).toBe("Running");
    expect(toolVerb("error", true)).toBe("Ran");
  });
});
