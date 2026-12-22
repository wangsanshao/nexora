import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient, type AgentClientOptions } from "../../src/application/client/agent-client.js";
import { createFakeReadFileTool } from "../../src/application/tools/fake-tools.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { threadId, type AgentItem, type ModelItem, type ThreadState } from "../../src/domain/model.js";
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

  it("truncates explicitly configured text and entries without changing default full history", async () => {
    const state = await completedTurnState();

    // Explicit limits keep their opt-in behaviour for bounded callers.
    const truncated = buildTranscript(state, { maxTextChars: 4 });
    expect(truncated[0]?.text).toBe("…ompt");

    const newest = buildTranscript(state, { maxEntries: 2 });
    expect(newest.map((entry) => entry.kind)).toEqual(["tool_call", "agent"]);
  }, 30_000);

  it("keeps an 8555-character, 251-line assistant reply complete from the first line", () => {
    const lines = Array.from({ length: 251 }, (_, index) => `line-${String(index).padStart(3, "0")}: 内容`);
    const base = lines.join("\n");
    const reply = `${base}${"x".repeat(8555 - base.length)}`;
    expect(reply).toHaveLength(8555);
    expect(reply.split("\n")).toHaveLength(251);

    const state = syntheticState({
      modelItems: [userItem("u1", 1, "user request")],
      agentItems: [agentMessage("a1", "a1", 2, reply)],
    });
    const entries = buildTranscript(state);
    expect(entries).toHaveLength(2);
    const agent = entries[1]!;
    expect(agent.kind).toBe("agent");
    expect(agent.text).toBe(reply);
    expect(agent.text.startsWith("line-000: 内容")).toBe(true);
    expect(agent.text.split("\n")).toHaveLength(251);
    expect(agent.text.includes("…一遍")).toBe(false);
  });

  it("keeps every entry beyond the old 50-entry default and both message projections", () => {
    const userText = "U".repeat(4_500);
    const reasoningText = "R".repeat(4_500);
    const modelItems: ModelItem[] = [];
    const agentItems: AgentItem[] = [];
    for (let index = 0; index < 40; index += 1) {
      const sequence = index * 2 + 1;
      modelItems.push(userItem(`u-${index}`, sequence, index === 0 ? userText : `prompt ${index}`));
    }
    // Committed assistant/reasoning model items projected by agent items.
    modelItems.push(
      { id: "model-reasoning", type: "reasoning_summary", appendedRecordSequence: 81, text: reasoningText } as unknown as ModelItem,
      { id: "model-agent", type: "assistant_message", appendedRecordSequence: 82, text: "projected reply" } as unknown as ModelItem,
      // A model-only assistant message with no agent projection must not vanish.
      { id: "model-only", type: "assistant_message", appendedRecordSequence: 83, text: "model only reply" } as unknown as ModelItem,
    );
    agentItems.push(
      reasoningSummary("agent-reasoning", "model-reasoning", 81, reasoningText),
      agentMessage("agent-reply", "model-agent", 82, "projected reply"),
      // An agent-only user message with no model projection must not vanish.
      { id: "agent-user", type: "userMessage", sourceModelItemId: "missing-model", appendedRecordSequence: 84, text: "agent only user" } as unknown as AgentItem,
    );

    const entries = buildTranscript(syntheticState({ modelItems, agentItems }));
    expect(entries).toHaveLength(44);
    expect(entries.filter((entry) => entry.kind === "user")).toHaveLength(41);
    expect(entries.filter((entry) => entry.kind === "agent")).toHaveLength(2);
    expect(entries.filter((entry) => entry.kind === "reasoning")).toHaveLength(1);
    expect(entries[0]?.text).toBe(userText);
    expect(entries.find((entry) => entry.id === "agent-reasoning")?.text).toBe(reasoningText);
    expect(entries.filter((entry) => entry.text === "projected reply")).toHaveLength(1);
    expect(entries.find((entry) => entry.id === "model-only")?.text).toBe("model only reply");
    expect(entries.find((entry) => entry.id === "agent-user")?.text).toBe("agent only user");
  });

  it("exposes complete tool inputs, apply_patch diffs and tool output in expandable fields", () => {
    const longPath = `${"deep/".repeat(40)}file.ts`;
    const longCommand = "echo";
    const longArgs = Array.from({ length: 60 }, (_, index) => `arg-${index}-${"x".repeat(12)}`);
    const changes = Array.from({ length: 6 }, (_, fileIndex) => {
      const find = Array.from({ length: 8 }, (_, line) => `old-${fileIndex}-${line}-${"f".repeat(150)}`).join("\n");
      const replace = Array.from({ length: 8 }, (_, line) => `new-${fileIndex}-${line}-${"r".repeat(150)}`).join("\n");
      return { relativePath: `src/file-${fileIndex}.ts`, expectedSha256: "sha256:one", find, replace };
    });
    const outputText = Array.from({ length: 30 }, (_, index) => `out-${index} ${"o".repeat(100)}`).join("\n");
    const state = syntheticState({
      modelItems: [
        {
          id: "patch-call", type: "tool_call", callId: "call-patch", appendedRecordSequence: 1,
          name: "apply_patch", argumentsJson: JSON.stringify({ changes }),
        } as unknown as ModelItem,
        {
          id: "patch-output", type: "tool_output", callId: "call-patch", appendedRecordSequence: 2,
          status: "ok", output: outputText,
        } as unknown as ModelItem,
        {
          id: "shell-call", type: "tool_call", callId: "call-shell", appendedRecordSequence: 3,
          name: "shell", argumentsJson: JSON.stringify({ command: longCommand, args: longArgs }),
        } as unknown as ModelItem,
        {
          id: "read-call", type: "tool_call", callId: "call-read", appendedRecordSequence: 4,
          name: "read_file", argumentsJson: JSON.stringify({ path: longPath }),
        } as unknown as ModelItem,
        {
          id: "read-output", type: "tool_output", callId: "call-read", appendedRecordSequence: 5,
          status: "ok", output: "z".repeat(20_000),
        } as unknown as ModelItem,
      ],
      agentItems: [],
    });
    const entries = buildTranscript(state);
    expect(entries).toHaveLength(3);

    const patch = entries[0]!;
    expect(patch.summary).toBe("6 files (+48 -48)");
    expect(patch.details?.[0]).toBe("src/file-0.ts (+8 -8)");
    expect(patch.details).toContain(`- old-0-0-${"f".repeat(150)}`);
    expect(patch.details).toContain(`+ new-5-7-${"r".repeat(150)}`);
    expect(patch.details).toContain("src/file-5.ts (+8 -8)");
    expect(patch.details?.some((line) => line.includes("more file(s)"))).toBe(false);
    expect(patch.details?.some((line) => line.includes("more line(s)"))).toBe(false);
    expect(patch.outputLines).toHaveLength(30);
    expect(patch.outputLines?.[0]).toBe(`out-0 ${"o".repeat(100)}`);
    expect(patch.outputLines?.[29]).toBe(`out-29 ${"o".repeat(100)}`);
    expect(patch.outputLines?.some((line) => line.includes("lines"))).toBe(false);

    const shell = entries[1]!;
    const fullCommand = `${longCommand} ${longArgs.join(" ")}`;
    expect(shell.summary).toMatch(/…$/);
    expect(shell.details).toContain(`command: ${fullCommand}`);

    const read = entries[2]!;
    expect(read.summary).toMatch(/…$/);
    expect(read.details).toContain(`path: ${longPath}`);
    expect(read.outputLines).toEqual(["z".repeat(20_000)]);
  });
});

function syntheticState(partial: Pick<ThreadState, "modelItems" | "agentItems">): ThreadState {
  return { modelItems: partial.modelItems, agentItems: partial.agentItems } as unknown as ThreadState;
}

function userItem(id: string, sequence: number, text: string): ModelItem {
  return { id, type: "user_message", appendedRecordSequence: sequence, text } as unknown as ModelItem;
}

function agentMessage(id: string, sourceModelItemId: string, sequence: number, text: string): AgentItem {
  return { id, type: "agentMessage", sourceModelItemId, appendedRecordSequence: sequence, text } as unknown as AgentItem;
}

function reasoningSummary(id: string, sourceModelItemId: string, sequence: number, text: string): AgentItem {
  return { id, type: "reasoningSummary", sourceModelItemId, appendedRecordSequence: sequence, text } as unknown as AgentItem;
}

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
