import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentClient, isOpaqueStateReplayable, type AgentClientOptions } from "../../../src/application/client/agent-client.js";
import { createFakeEchoTool } from "../../../src/application/tools/fake-tools.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { HeuristicTokenEstimator } from "../../../src/adapters/model/heuristic-token-estimator.js";
import { modelItemId, samplingStepId, threadId, turnId } from "../../../src/domain/model.js";
import type { PublicDraftEvent } from "../../../src/application/projection/public-draft-events.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../../adapters/persistence/test-state-directory-hooks.js";
import { PNG_IMAGE, JPEG_IMAGE, WEBP_IMAGE } from "../../fixtures/image-input-fixture.js";
import { FilesystemArtifactStore } from "../../../src/adapters/persistence/filesystem-artifact-store.js";
import { JsonlThreadJournal } from "../../../src/adapters/persistence/jsonl-thread-journal.js";
import { ensureThreadDirectory, threadJournalPath } from "../../../src/adapters/persistence/state-directory.js";

const THREAD_ID = threadId("thread-client");
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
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
    imageInput: false,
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

function imageProvider(seen: ModelRequest[] = []): ModelProvider {
  return {
    ...textProvider("image reply", seen),
    async resolveModel() {
      return { ...resolvedModel, capabilities: { ...resolvedModel.capabilities, imageInput: true } };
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

describe("AgentClient image input", () => {
  it("owns bytes before awaiting and replays artifact-backed image-only input", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, imageProvider(seen)));
    const bytes = Buffer.from(PNG_IMAGE);
    try {
      const running = client.runTurn("", { images: [{ content: bytes }, { content: JPEG_IMAGE }, { content: WEBP_IMAGE }] });
      bytes.fill(0);
      expect((await running).status).toBe("completed");
      const user = client.snapshot()!.modelItems.find((item) => item.type === "user_message")!;
      expect(user.type === "user_message" && user.images?.map((image) => image.mediaType)).toEqual([
        "image/png", "image/jpeg", "image/webp",
      ]);
      expect(client.snapshot()!.artifactReferences).toHaveLength(3);
      expect(JSON.stringify(user)).not.toContain(PNG_IMAGE.toString("base64"));
      expect(seen).toHaveLength(1);
    } finally {
      await client.close();
    }
    const reopened = await AgentClient.open(options(stateRoot, imageProvider()));
    try {
      const user = reopened.snapshot()!.modelItems[0]!;
      expect(user.type === "user_message" && user.images?.length).toBe(3);
      expect(reopened.snapshot()!.artifactReferences).toHaveLength(3);
    } finally { await reopened.close(); }
  }, 30_000);

  it("compacts image history without a token policy and keeps the window across Turns and reopen", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, imageProvider(seen)));
    let droppedId: string;
    try {
      expect((await client.runTurn("old", { images: Array.from({ length: 4 }, () => ({ content: PNG_IMAGE })) })).status).toBe("completed");
      droppedId = client.snapshot()!.modelItems[0]!.id;
      expect((await client.runTurn("current", { images: [{ content: JPEG_IMAGE }] })).status).toBe("completed");
      expect(client.snapshot()!.checkpoints).toHaveLength(1);
      expect(seen[1]!.input.some((item) => item.itemId === droppedId)).toBe(false);
      expect(seen[1]!.input.filter((item) => item.type === "user_message").at(-1)).toMatchObject({
        text: "current", images: [{ mediaType: "image/jpeg" }],
      });
      expect((await client.runTurn("text after compaction")).status).toBe("completed");
      expect(client.snapshot()!.checkpoints).toHaveLength(1);
      expect(seen[2]!.input.some((item) => item.itemId === droppedId)).toBe(false);
      // Compaction only removes context, not canonical artifacts or history.
      expect(client.snapshot()!.artifactReferences).toHaveLength(2);
    } finally { await client.close(); }
    const reopenedSeen: ModelRequest[] = [];
    const reopened = await AgentClient.open(options(stateRoot, imageProvider(reopenedSeen)));
    try {
      expect((await reopened.runTurn("after reopen")).status).toBe("completed");
      expect(reopenedSeen[0]!.input.some((item) => item.itemId === droppedId!)).toBe(false);
      expect((await reopened.runTurn("next window", { images: Array.from({ length: 4 }, () => ({ content: WEBP_IMAGE })) })).status).toBe("completed");
      expect(reopened.snapshot()!.checkpoints).toHaveLength(2);
      expect(reopened.snapshot()!.checkpoints[1]!.droppedItemIds).toContain(droppedId!);
      expect((await reopened.runTurn("still usable")).status).toBe("completed");
    } finally { await reopened.close(); }
  }, 30_000);

  it.each([false, true])("carries image summaries through repeated compaction and reopen (summary failure %s)", async (failSecondSummary) => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const summarize = vi.fn(async ({ texts }: { texts: readonly string[] }) => ({ text: texts.join(" ") }));
    const configured = {
      ...options(stateRoot, imageProvider(seen)),
      contextBudget: { contextWindowTokens: 100_000, estimator: new HeuristicTokenEstimator(), strategy: "summarized" as const },
      contextSummarizer: { summarize },
    };
    const client = await AgentClient.open(configured);
    try {
      await client.runTurn("old input", { images: Array.from({ length: 4 }, () => ({ content: PNG_IMAGE })) });
      expect((await client.runTurn("new input", { images: [{ content: JPEG_IMAGE }] })).status).toBe("completed");
      expect(summarize).toHaveBeenCalledOnce();
      expect(summarize.mock.calls[0]![0].texts.join(" ")).toContain("[4 images omitted]");
      expect(client.snapshot()!.checkpoints[0]!.summary!.text).toContain("[4 images omitted]");
      expect(seen[1]!.snapshot.context.fragments[0]!.content).toContain("[4 images omitted]");
    } finally { await client.close(); }
    const reopened = await AgentClient.open(configured);
    try {
      expect((await reopened.runTurn("follow up")).status).toBe("completed");
      expect(seen[2]!.snapshot.context.fragments[0]!.content).toContain("[4 images omitted]");
      expect(summarize).toHaveBeenCalledOnce();
      if (failSecondSummary) summarize.mockRejectedValueOnce(new Error("summary unavailable"));
      expect((await reopened.runTurn("third input", { images: Array.from({ length: 4 }, () => ({ content: WEBP_IMAGE })) })).status).toBe("completed");
      expect(summarize).toHaveBeenCalledTimes(2);
      const summary = reopened.snapshot()!.checkpoints.at(-1)!.summary!;
      expect(summary.text).toContain("old input");
      expect(summary.text).toContain("[4 images omitted]");
      if (!failSecondSummary) expect(summary.text).toContain("[1 images omitted]");
      expect(seen[3]!.snapshot.context.fragments).toHaveLength(1);
      expect((await reopened.runTurn("after second compaction")).status).toBe("completed");
      expect(seen[4]!.snapshot.context.fragments).toEqual(seen[3]!.snapshot.context.fragments);
    } finally { await reopened.close(); }
    const third = await AgentClient.open(configured);
    try {
      expect((await third.runTurn("after second reopen")).status).toBe("completed");
      expect(seen[5]!.snapshot.context.fragments).toEqual(seen[3]!.snapshot.context.fragments);
    } finally { await third.close(); }
  }, 30_000);

  it("rejects stricter per-request upload budgets before storing blobs or queuing", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const initial = await AgentClient.open(options(stateRoot, imageProvider(seen)));
    await initial.runTurn("baseline");
    await initial.close();
    const limits = seen[0]!.limits;
    const images = [{ content: PNG_IMAGE }, { content: JPEG_IMAGE }];
    const encodedBytes = PNG_IMAGE.toString("base64").length + JPEG_IMAGE.toString("base64").length;
    const variants = [
      { ...limits, maxImages: 1 },
      { ...limits, maxImageBytes: PNG_IMAGE.length - 1 },
      { ...limits, maxTotalImageBytes: PNG_IMAGE.length + JPEG_IMAGE.length - 1 },
      { ...limits, maxEncodedImageBytes: encodedBytes - 1 },
      { ...limits, inputJson: { ...limits.inputJson, maxStringBytes: PNG_IMAGE.toString("base64").length - 1 } },
    ];
    const put = vi.spyOn(FilesystemArtifactStore.prototype, "put");
    for (const requestLimits of variants) {
      const client = await AgentClient.open({ ...options(stateRoot, imageProvider()), requestLimits });
      try {
        const before = client.snapshot();
        await expect(client.runTurn("too large", { images })).rejects.toMatchObject({
          failure: { code: "image_request_limits_exceeded" },
        });
        expect(client.snapshot()).toEqual(before);
        expect(put).not.toHaveBeenCalled();
      } finally { await client.close(); }
    }
  }, 30_000);

  it.each(["raw", "encoded", "count"] as const)("compacts cross-Turn %s image budgets", async (kind) => {
    const baselineRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const baseline = await AgentClient.open(options(baselineRoot, imageProvider(seen)));
    await baseline.runTurn("limits");
    await baseline.close();
    const limits = seen[0]!.limits;
    const requestLimits = {
      ...limits,
      ...(kind === "count" ? { maxImages: 1 } : kind === "raw"
        ? { maxTotalImageBytes: PNG_IMAGE.length + JPEG_IMAGE.length - 1 }
        : { maxEncodedImageBytes: PNG_IMAGE.toString("base64").length + JPEG_IMAGE.toString("base64").length - 1 }),
    };
    const requests: ModelRequest[] = [];
    const client = await AgentClient.open({ ...options(tempRoot(), imageProvider(requests)), requestLimits });
    try {
      expect((await client.runTurn("first", { images: [{ content: PNG_IMAGE }] })).status).toBe("completed");
      expect((await client.runTurn("second", { images: [{ content: JPEG_IMAGE }] })).status).toBe("completed");
      expect(client.snapshot()!.checkpoints).toHaveLength(1);
      expect(requests[1]!.input.flatMap((item) => item.type === "user_message" ? item.images ?? [] : []).map((image) => image.mediaType))
        .toEqual(["image/jpeg"]);
      expect((await client.runTurn("text")).status).toBe("completed");
    } finally { await client.close(); }
  }, 30_000);

  it("deduplicates stored references when the same image is reused", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, imageProvider()));
    try {
      await client.runTurn("first", { images: [{ content: PNG_IMAGE }] });
      await client.runTurn("second", { images: [{ content: PNG_IMAGE }] });
      expect(client.snapshot()!.artifactReferences).toHaveLength(1);
      expect(client.snapshot()!.turns).toHaveLength(2);
    } finally { await client.close(); }
  }, 30_000);

  it("rejects unsupported models, formats and legacy layout before queuing", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, textProvider("ok")));
    try {
      await expect(client.runTurn("hi", { images: [{ content: PNG_IMAGE }] })).rejects.toMatchObject({
        failure: { code: "image_input_not_supported" },
      });
      expect(client.snapshot()).toBeNull();
    } finally { await client.close(); }
    const legacyRoot = tempRoot();
    ensureThreadDirectory(legacyRoot, THREAD_ID, testStateDirectoryHooks);
    writeFileSync(threadJournalPath(legacyRoot, THREAD_ID), "", { mode: 0o600 });
    const legacy = new JsonlThreadJournal(THREAD_ID, threadJournalPath(legacyRoot, THREAD_ID), {
      stateDirectoryHooks: testStateDirectoryHooks, durabilityHooks: testDurabilityHooks,
    });
    legacy.close();
    const legacyClient = await AgentClient.open(options(legacyRoot, imageProvider()));
    try {
      await expect(legacyClient.runTurn("hi", { images: [{ content: PNG_IMAGE }] })).rejects.toMatchObject({
        failure: { code: "image_storage_not_supported" },
      });
      await expect(legacyClient.runTurn("hi", { images: [{ content: Buffer.from("<svg />") }] })).rejects.toMatchObject({
        failure: { code: "unsupported_image_format" },
      });
      expect(legacyClient.snapshot()).toBeNull();
    } finally { await legacyClient.close(); }
  }, 30_000);

  it("cancels preparation and rejects concurrent submissions without queuing a Turn", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, imageProvider()));
    try {
      const running = client.runTurn("hi", { images: [{ content: PNG_IMAGE }] }).catch((error: unknown) => error);
      await expect(client.runTurn("second")).rejects.toThrow("active Turn");
      await client.interrupt();
      expect(await running).toMatchObject({ failure: { kind: "aborted" } });
      expect(client.snapshot()?.turns).toHaveLength(0);
    } finally { await client.close(); }
  }, 30_000);

  it("closes after draining cancelled preparation", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, imageProvider()));
    const running = client.runTurn("hi", { images: [{ content: PNG_IMAGE }] }).catch((error: unknown) => error);
    await client.close();
    expect(await running).toMatchObject({ failure: { kind: "aborted" } });
    await expect(client.runTurn("after close")).rejects.toThrow("closed");
  }, 30_000);

  it("does not leave the first uploaded blob referenced when a second upload fails", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open(options(stateRoot, imageProvider()));
    const put = FilesystemArtifactStore.prototype.put;
    let count = 0;
    vi.spyOn(FilesystemArtifactStore.prototype, "put").mockImplementation(function (this: FilesystemArtifactStore, input, signal) {
      if (++count === 2) throw new Error("Image upload failed");
      return put.call(this, input, signal);
    });
    try {
      await expect(client.runTurn("hi", { images: [{ content: PNG_IMAGE }, { content: JPEG_IMAGE }] })).rejects.toThrow("Image upload failed");
      expect(client.snapshot()!.turns).toHaveLength(0);
      expect(client.snapshot()!.artifactReferences).toHaveLength(0);
      const store = new FilesystemArtifactStore({ stateRoot, maxArtifactBytes: 4 * 1024 * 1024,
        maxTotalArtifactBytes: 64 * 1024 * 1024, minFreeBytes: 0,
        stateDirectoryHooks: testStateDirectoryHooks });
      expect(store.scanOrphans({ threadId: THREAD_ID, referencedArtifacts: [] }).orphanArtifacts).toHaveLength(1);
    } finally { await client.close(); }
  }, 30_000);
});

describe("AgentClient", () => {
  it("does not create storage when startup is cancelled during model resolution", async () => {
    const root = path.join(tempRoot(), "not-created");
    const controller = new AbortController();
    const provider = textProvider("unused");
    provider.resolveModel = async () => { controller.abort(new Error("startup_cancelled")); return resolvedModel; };
    await expect(AgentClient.open({ ...options(root, provider), signal: controller.signal })).rejects.toThrow("startup_cancelled");
    expect(existsSync(root)).toBe(false);
  });
  it("rejects non-JSON sampling configuration before acquiring storage or resolving a provider", async () => {
    const stateRoot = path.join(tempRoot(), "not-created");
    const provider = textProvider("unused");
    const resolve = vi.spyOn(provider, "resolveModel");
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(AgentClient.open({ ...options(stateRoot, provider), modelParameters: cyclic as never })).rejects.toThrow();
    expect(resolve).not.toHaveBeenCalled();
    expect(existsSync(stateRoot)).toBe(false);
  });

  it("preserves the original Thread revision while recording current sampling configuration after reopen", async () => {
    const stateRoot = tempRoot();
    const first = await AgentClient.open({ ...options(stateRoot, textProvider("first")), configRevision: "initial-config", policyRevision: "initial-policy" });
    await first.runTurn("first");
    await first.close();
    const seen: ModelRequest[] = [];
    const parameters = { temperature: 0.4 };
    const second = await AgentClient.open({ ...options(stateRoot, textProvider("second", seen)),
      configRevision: "current-config", policyRevision: "current-policy", modelParameters: parameters });
    parameters.temperature = 1.5;
    try {
      expect((await second.runTurn("second")).status).toBe("completed");
      expect(second.snapshot()!.thread.configRevision).toBe("initial-config");
      expect(second.snapshot()!.samplingSteps[0]!.snapshot.configRevision).toBe("initial-config");
      expect(second.snapshot()!.samplingSteps[1]!.snapshot).toMatchObject({
        configRevision: "current-config", policyRevision: "current-policy", model: { parameters: { temperature: 0.4 } },
      });
      expect(seen[0]!.snapshot.model.parameters).toEqual({ temperature: 0.4 });
    } finally { await second.close(); }
    const third = await AgentClient.open(options(stateRoot, textProvider("third")));
    try {
      expect(third.snapshot()!.thread.configRevision).toBe("initial-config");
      expect(third.snapshot()!.samplingSteps[1]!.snapshot.configRevision).toBe("current-config");
    } finally { await third.close(); }
  }, 30_000);

  it("owns sampling-only Turn overrides and restores the base configuration for the next Turn", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open({ ...options(stateRoot, textProvider("ok", seen)), configRevision: "base-config", modelParameters: { temperature: 0.3 } });
    try {
      const overrides = { modelParameters: { temperature: 0.8 }, retryPolicy: { maxAttempts: 1 } };
      const running = client.runTurn("override", { configOverrides: overrides });
      overrides.modelParameters.temperature = 1.2;
      expect((await running).status).toBe("completed");
      expect(seen[0]!.snapshot.model.parameters).toEqual({ temperature: 0.8 });
      expect(seen[0]!.snapshot.configRevision).not.toBe("base-config");
      expect((await client.runTurn("base")).status).toBe("completed");
      expect(seen[1]!.snapshot.model.parameters).toEqual({ temperature: 0.3 });
      expect(seen[1]!.snapshot.configRevision).toBe("base-config");
      const before = client.snapshot();
      await expect(client.runTurn("invalid", { configOverrides: { permissionProfile: "dangerous-host-access" } as never })).rejects.toThrow();
      expect(client.snapshot()).toEqual(before);
    } finally { await client.close(); }
  }, 30_000);
  it("preserves provider-specific base parameters when applying retry-only Turn overrides", async () => {
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open({ ...options(tempRoot(), textProvider("ok", seen)),
      modelParameters: { reasoning: { effort: "high" }, temperature: 0.4 } });
    try {
      expect((await client.runTurn("retry only", { configOverrides: { retryPolicy: { maxAttempts: 1 } } })).status).toBe("completed");
      expect(seen[0]!.snapshot.model.parameters).toEqual({ reasoning: { effort: "high" }, temperature: 0.4 });
      expect((await client.runTurn("sampling override", { configOverrides: { modelParameters: { temperature: 0.8 } } })).status).toBe("completed");
      expect(seen[1]!.snapshot.model.parameters).toEqual({ reasoning: { effort: "high" }, temperature: 0.8 });
    } finally { await client.close(); }
  }, 30_000);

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
            imageInput: false,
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

describe("AgentClient context budget (ADR-0050)", () => {
  it("fails a Turn with a fixed code, and no provider call, when tool specs alone exceed the window", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = {
      ...textProvider("never sampled", seen),
      async resolveModel() { return { ...resolvedModel, capabilities: { ...resolvedModel.capabilities, toolCalls: true } }; },
    };
    const tools = new ToolRegistry();
    tools.register(createFakeEchoTool());
    const client = await AgentClient.open({
      ...options(stateRoot, provider),
      tools,
      // A 40-token window cannot hold even one tool definition.
      contextBudget: { contextWindowTokens: 40, estimator: new HeuristicTokenEstimator() },
    });
    try {
      const result = await client.runTurn("hello");
      expect(result.status).toBe("failed");
      expect(result.failure?.code).toBe("context_overhead_exceeded");
      expect(seen).toHaveLength(0);
      expect(client.snapshot()!.checkpoints).toHaveLength(0);
    } finally { await client.close(); }
  }, 30_000);

  it("samples normally when the same tool specs fit the window", async () => {
    const stateRoot = tempRoot();
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = {
      ...textProvider("ok", seen),
      async resolveModel() { return { ...resolvedModel, capabilities: { ...resolvedModel.capabilities, toolCalls: true } }; },
    };
    const tools = new ToolRegistry();
    tools.register(createFakeEchoTool());
    const client = await AgentClient.open({
      ...options(stateRoot, provider), tools,
      contextBudget: { contextWindowTokens: 100_000, estimator: new HeuristicTokenEstimator() },
    });
    try {
      expect((await client.runTurn("hello")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.estimatedTokens).toBeGreaterThan(
        new HeuristicTokenEstimator().estimateToolSpecs(seen[0]!.snapshot.tools.visibleSpecs) - 1,
      );
    } finally { await client.close(); }
  }, 30_000);
});

describe("AgentClient per-Turn model selection", () => {
  function switchingProvider(seen: ModelRequest[], model: string, imageInput: boolean): ModelProvider {
    return {
      id: "scripted",
      async resolveModel() {
        return { ...resolvedModel, model, capabilities: { ...resolvedModel.capabilities, imageInput } };
      },
      sample(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        seen.push(request);
        return (async function* () {
          yield { type: "response.started", responseId: "response-2", requestId: "request-2" };
          yield { type: "output_text.delta", providerItemId: "provider-text-2", delta: "ok" };
          yield { type: "output_text.done", providerItemId: "provider-text-2", text: "ok" };
          yield { type: "response.completed", responseId: "response-2" };
        })();
      },
    };
  }

  it("runs a Turn on the provider it selects instead of the one it opened with", async () => {
    const stateRoot = tempRoot();
    const primarySeen: ModelRequest[] = [];
    const alternateSeen: ModelRequest[] = [];
    const client = await AgentClient.open({
      ...options(stateRoot, switchingProvider(primarySeen, "primary-model", false)),
      resolveModelProvider: async () => switchingProvider(alternateSeen, "alternate-model", false),
    });
    try {
      expect((await client.runTurn("hello", { configOverrides: { model: { provider: "scripted", id: "alternate-model" } } })).status)
        .toBe("completed");
      expect(alternateSeen).toHaveLength(1);
      expect(primarySeen).toHaveLength(0);
      expect(client.snapshot()!.samplingSteps[0]!.snapshot.model.model).toBe("alternate-model");
    } finally {
      await client.close();
    }
  }, 20_000);

  it("judges images against the selected model and refuses switching without a resolver", async () => {
    const stateRoot = tempRoot();
    const client = await AgentClient.open({
      ...options(stateRoot, switchingProvider([], "primary-model", true)),
      resolveModelProvider: async () => switchingProvider([], "no-image-model", false),
    });
    try {
      await expect(client.runTurn("", {
        images: [{ content: Buffer.from(PNG_IMAGE) }],
        configOverrides: { model: { provider: "scripted", id: "no-image-model" } },
      })).rejects.toMatchObject({ failure: { code: "image_input_not_supported" } });
    } finally {
      await client.close();
    }

    const fixed = await AgentClient.open(options(tempRoot(), switchingProvider([], "primary-model", false)));
    try {
      await expect(fixed.runTurn("hello", { configOverrides: { model: { provider: "scripted", id: "other" } } }))
        .rejects.toMatchObject({ failure: { code: "model_switch_unavailable" } });
    } finally {
      await fixed.close();
    }
  }, 20_000);
});

describe("isOpaqueStateReplayable", () => {
  const opaqueItem = {
    type: "provider_opaque_state" as const,
    id: modelItemId("opaque-1"),
    threadId: THREAD_ID,
    turnId: turnId("turn-1"),
    stepId: samplingStepId("step-1"),
    appendedRecordSequence: 1,
    providerItemId: "response-1-reasoning",
    provider: "deepseek",
    compatibilityKey: "openai-chat:deepseek:reasoning-content:v1",
    payloadVersion: 1,
    payload: { reasoning: "because" },
  };
  const model = (overrides: Partial<ResolvedModel> = {}): ResolvedModel => ({
    ...resolvedModel,
    provider: "deepseek",
    capabilities: { ...resolvedModel.capabilities, providerOpaqueState: true },
    opaqueStateCompatibilityKey: "openai-chat:deepseek:reasoning-content:v1",
    ...overrides,
  });

  it("keeps state for the provider that issued it", () => {
    expect(isOpaqueStateReplayable(opaqueItem, model())).toBe(true);
  });

  it("drops state from another provider, key, or a model without the capability", () => {
    expect(isOpaqueStateReplayable(opaqueItem, model({ provider: "anthropic" }))).toBe(false);
    expect(isOpaqueStateReplayable(opaqueItem, model({ opaqueStateCompatibilityKey: "anthropic:messages:v1" }))).toBe(false);
    expect(isOpaqueStateReplayable(opaqueItem, model({
      capabilities: { ...resolvedModel.capabilities, providerOpaqueState: false },
      opaqueStateCompatibilityKey: null,
    }))).toBe(false);
    expect(isOpaqueStateReplayable({ ...opaqueItem, type: "assistant_message", text: "hi" } as never, model())).toBe(true);
  });
});
