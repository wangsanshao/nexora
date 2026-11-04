import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient } from "../../src/application/client/agent-client.js";
import { ApprovalQueue } from "../../src/application/approval/approval-queue.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { AppServer } from "../../src/app-server/server.js";
import { createScriptedChatProvider } from "../../src/cli/scripted-chat-provider.js";
import { threadId } from "../../src/domain/model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { approvalResolverInput } from "../tui/approval-fixture.js";
import { InputFeed, OutputSink, request, waitFor } from "./harness.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-app-server-"));
  roots.push(root);
  return root;
}

const streamedModel: ResolvedModel = {
  provider: "scripted",
  model: "app-server-test",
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

function usageProvider(): ModelProvider {
  return {
    id: "scripted",
    async resolveModel() {
      return streamedModel;
    },
    sample(): AsyncIterable<ModelStreamEvent> {
      const events: ModelStreamEvent[] = [
        { type: "response.started", responseId: "response-1", requestId: "req-app-server" },
        { type: "output_text.done", providerItemId: "provider-text-1", text: "priced" },
        {
          type: "usage",
          serviceTier: "default",
          usage: {
            inputTokens: 40,
            outputTokens: 10,
            totalTokens: 50,
            cachedInputTokens: 8,
            reasoningOutputTokens: 2,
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
}

function gatedProvider(gate: Promise<void>): ModelProvider {
  return {
    id: "scripted",
    async resolveModel() {
      return streamedModel;
    },
    sample(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "response.started", responseId: "response-1", requestId: "request-1" } satisfies ModelStreamEvent;
          yield { type: "output_text.delta", providerItemId: "provider-text-1", delta: "par" } satisfies ModelStreamEvent;
          await gate;
          yield { type: "output_text.done", providerItemId: "provider-text-1", text: "partial" } satisfies ModelStreamEvent;
          yield { type: "response.completed", responseId: "response-1" } satisfies ModelStreamEvent;
        },
      };
    },
  };
}

interface Setup {
  readonly input: InputFeed;
  readonly output: OutputSink;
  readonly approvals: ApprovalQueue;
  readonly done: Promise<number>;
  readonly client: AgentClient;
  close(): Promise<void>;
}

async function setup(options: { provider?: ModelProvider; blockAfter?: number; maxQueuedNotifications?: number; maxLineBytes?: number } = {}): Promise<Setup> {
  const stateRoot = tempRoot();
  const approvals = new ApprovalQueue();
  const openClient = (id: ReturnType<typeof threadId>) =>
    AgentClient.open({
      stateRoot,
      threadId: id,
      workspaceRoot: stateRoot,
      provider: options.provider ?? createScriptedChatProvider(),
      tools: new ToolRegistry(),
      approvalResolver: approvals.resolver,
      modelName: "scripted-chat",
      configRevision: "config-1",
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "app-server-test",
    });
  const client = await openClient(threadId("thread-app-server-1"));
  const input = new InputFeed();
  const output = new OutputSink(options.blockAfter);
  const server = new AppServer({
    client,
    openThread: openClient,
    approval: approvals,
    stdin: input,
    stdout: output as unknown as NodeJS.WritableStream,
    stderr: { write: () => undefined },
    newThreadId: () => "thread-app-server-2",
    ...(options.maxQueuedNotifications === undefined ? {} : { maxQueuedNotifications: options.maxQueuedNotifications }),
    ...(options.maxLineBytes === undefined ? {} : { maxLineBytes: options.maxLineBytes }),
  });
  const done = server.run();
  return {
    input,
    output,
    approvals,
    done,
    client,
    async close() {
      input.end();
      await done.catch(() => undefined);
    },
  };
}

function responses(output: OutputSink): Array<Record<string, unknown>> {
  return output.messages().filter((message) => message["id"] !== undefined);
}

function notifications(output: OutputSink): Array<Record<string, unknown>> {
  return output.messages().filter((message) => message["method"] !== undefined && message["id"] === undefined);
}

function resultFor(output: OutputSink, id: number): Record<string, unknown> | undefined {
  return responses(output).find((message) => message["id"] === id);
}

describe("AppServer", () => {
  it("negotiates initialize, rejects unknown methods and invalid params", async () => {
    const env = await setup();
    try {
      env.input.push(request(1, "initialize", { protocolRevision: 1, clientName: "test" }));
      await waitFor(() => resultFor(env.output, 1) !== undefined);
      expect(resultFor(env.output, 1)).toMatchObject({
        jsonrpc: "2.0",
        result: {
          protocol: "nexora.app-server",
          revision: 1,
          capabilities: { approval: true, steering: false, threads: true },
          threadId: "thread-app-server-1",
        },
      });

      env.input.push(request(2, "initialize", { protocolRevision: 2 }));
      await waitFor(() => resultFor(env.output, 2) !== undefined);
      expect(resultFor(env.output, 2)?.["error"]).toMatchObject({ data: { code: "unsupported_protocol_revision" } });

      env.input.push(request(3, "no/such/method"));
      await waitFor(() => resultFor(env.output, 3) !== undefined);
      expect(resultFor(env.output, 3)?.["error"]).toMatchObject({ code: -32601 });

      env.input.push(request(4, "turn/start", { prompt: "" }));
      await waitFor(() => resultFor(env.output, 4) !== undefined);
      expect(resultFor(env.output, 4)?.["error"]).toMatchObject({ code: -32602 });

      env.input.push("{not json");
      await waitFor(() => responses(env.output).some((message) => message["id"] === null));
      expect(responses(env.output).find((message) => message["id"] === null)?.["error"]).toMatchObject({ code: -32700 });

      env.input.push(JSON.stringify({ jsonrpc: "2.0", id: 5, params: {} }));
      await waitFor(() => resultFor(env.output, 5) !== undefined);
      expect(resultFor(env.output, 5)?.["error"]).toMatchObject({ code: -32600 });
    } finally {
      await env.close();
    }
  }, 30_000);

  it("requires initialize before other methods", async () => {
    const env = await setup();
    try {
      env.input.push(request(1, "thread/read"));
      await waitFor(() => resultFor(env.output, 1) !== undefined);
      expect(resultFor(env.output, 1)?.["error"]).toMatchObject({ data: { code: "not_initialized" } });
    } finally {
      await env.close();
    }
  }, 30_000);

  it("streams a Turn as ordered notifications and serves thread/read", async () => {
    const env = await setup();
    try {
      env.input.push(request(1, "initialize", {}));
      await waitFor(() => resultFor(env.output, 1) !== undefined);

      env.input.push(request(2, "turn/start", { prompt: "hello" }));
      await waitFor(() => resultFor(env.output, 2) !== undefined);
      expect(resultFor(env.output, 2)?.["result"]).toMatchObject({ threadId: "thread-app-server-1", accepted: true });

      await waitFor(() => notifications(env.output).some((message) => message["method"] === "turn/completed"));
      const methods = notifications(env.output).map((message) => message["method"]);
      expect(methods[0]).toBe("turn/started");
      expect(methods).toContain("item/completed");
      expect(methods.at(-1)).toBe("turn/completed");

      const seqs = notifications(env.output).map((message) => (message["params"] as { seq: number }).seq);
      expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
      expect(new Set(seqs).size).toBe(seqs.length);

      env.input.push(request(3, "thread/read"));
      await waitFor(() => resultFor(env.output, 3) !== undefined);
      const snapshot = resultFor(env.output, 3)?.["result"] as { turns: Array<{ status: string }>; items: unknown[]; lastSequence: number };
      expect(snapshot.turns.at(-1)?.status).toBe("completed");
      expect(snapshot.items.length).toBeGreaterThanOrEqual(2);
      expect(snapshot.lastSequence).toBe(seqs.at(-1));
    } finally {
      await env.close();
    }
  }, 30_000);

  it("exposes exact usage on thread/read turns", async () => {
    const env = await setup({ provider: usageProvider() });
    try {
      env.input.push(request(1, "initialize", {}));
      await waitFor(() => resultFor(env.output, 1) !== undefined);

      env.input.push(request(2, "turn/start", { prompt: "price this" }));
      await waitFor(() => notifications(env.output).some((message) => message["method"] === "turn/completed"));

      env.input.push(request(3, "thread/read"));
      await waitFor(() => resultFor(env.output, 3) !== undefined);

      const snapshot = resultFor(env.output, 3)?.["result"] as {
        turns: Array<Record<string, unknown>>;
      };
      expect(snapshot.turns.at(-1)).toMatchObject({
        status: "completed",
        usage: {
          inputTokens: 40,
          outputTokens: 10,
          totalTokens: 50,
          cachedInputTokens: 8,
          reasoningOutputTokens: 2,
          serviceTier: "default",
        },
      });
    } finally {
      await env.close();
    }
  }, 30_000);

  it("bridges approvals and rejects mismatched approval ids", async () => {
    const env = await setup();
    try {
      env.input.push(request(1, "initialize", {}));
      await waitFor(() => resultFor(env.output, 1) !== undefined);

      const pending = env.approvals.resolver.resolve(approvalResolverInput());
      await waitFor(() => notifications(env.output).some((message) => message["method"] === "approval/requested"));
      const requested = notifications(env.output).find((message) => message["method"] === "approval/requested");
      expect(requested?.["params"]).toMatchObject({
        approvalId: "approval-1",
        toolName: "apply_patch",
        risk: "write",
        target: "src/a.ts",
      });
      expect(JSON.stringify(requested)).not.toContain("find");

      env.input.push(request(2, "approval/respond", { approvalId: "approval-9", decision: "approved" }));
      await waitFor(() => resultFor(env.output, 2) !== undefined);
      expect(resultFor(env.output, 2)?.["error"]).toMatchObject({ data: { code: "approval_not_found" } });

      env.input.push(request(3, "approval/respond", { approvalId: "approval-1", decision: "approved" }));
      await waitFor(() => resultFor(env.output, 3) !== undefined);
      expect(resultFor(env.output, 3)?.["result"]).toMatchObject({ resolved: true });
      await expect(pending).resolves.toMatchObject({ status: "approved" });
    } finally {
      await env.close();
    }
  }, 30_000);

  it("interrupts a running Turn", async () => {
    let releaseGate = (): void => undefined;
    const gated = new Promise<void>((resolve) => {
      releaseGate = () => resolve();
    });
    const env = await setup({ provider: gatedProvider(gated) });
    try {
      env.input.push(request(1, "initialize", {}));
      await waitFor(() => resultFor(env.output, 1) !== undefined);
      env.input.push(request(2, "turn/start", { prompt: "go" }));
      await waitFor(() => resultFor(env.output, 2) !== undefined);
      await waitFor(() => notifications(env.output).some((message) => message["method"] === "turn/started"));

      env.input.push(request(3, "turn/interrupt"));
      await waitFor(() => resultFor(env.output, 3) !== undefined);
      expect(resultFor(env.output, 3)?.["result"]).toMatchObject({ status: "interrupt_requested" });
      await waitFor(() => notifications(env.output).some((message) => message["method"] === "turn/interrupted"));

      env.input.push(request(4, "turn/interrupt"));
      await waitFor(() => resultFor(env.output, 4) !== undefined);
      expect(resultFor(env.output, 4)?.["result"]).toMatchObject({ status: "idle" });
    } finally {
      releaseGate();
      await env.close();
    }
  }, 30_000);

  it("creates and switches Threads and lists persisted Threads", async () => {
    const env = await setup();
    try {
      env.input.push(request(1, "initialize", {}));
      await waitFor(() => resultFor(env.output, 1) !== undefined);

      env.input.push(request(2, "thread/create", {}));
      await waitFor(() => resultFor(env.output, 2) !== undefined);
      expect(resultFor(env.output, 2)?.["result"]).toMatchObject({ threadId: "thread-app-server-2" });

      env.input.push(request(3, "turn/start", { prompt: "second thread" }));
      await waitFor(() => resultFor(env.output, 3) !== undefined);
      await waitFor(() => notifications(env.output).some((message) => message["method"] === "turn/completed"));

      env.input.push(request(4, "thread/resume", { threadId: "thread-app-server-1" }));
      await waitFor(() => resultFor(env.output, 4) !== undefined);
      expect(resultFor(env.output, 4)?.["result"]).toMatchObject({ threadId: "thread-app-server-1" });

      env.input.push(request(5, "thread/list", { limit: 10 }));
      await waitFor(() => resultFor(env.output, 5) !== undefined);
      expect(resultFor(env.output, 5)?.["result"]).toBeDefined();
    } finally {
      await env.close();
    }
  }, 30_000);

  it("rejects unsupported turn/steer with an explicit code", async () => {
    const env = await setup();
    try {
      env.input.push(request(1, "initialize", {}));
      await waitFor(() => resultFor(env.output, 1) !== undefined);
      env.input.push(request(2, "turn/steer", { prompt: "change course" }));
      await waitFor(() => resultFor(env.output, 2) !== undefined);
      expect(resultFor(env.output, 2)?.["error"]).toMatchObject({ code: -32601, data: { code: "unsupported_method" } });
    } finally {
      await env.close();
    }
  }, 30_000);

  it("closes the connection when a line exceeds the byte cap", async () => {
    const env = await setup({ maxLineBytes: 64 });
    try {
      env.input.push("x".repeat(200));
      await expect(env.done).resolves.toBe(1);
      expect(responses(env.output).some((message) => message["id"] === null)).toBe(true);
    } finally {
      await env.close();
    }
  }, 30_000);

  it("faults on notification backpressure and resumes after drain", async () => {
    const env = await setup({ blockAfter: 2, maxQueuedNotifications: 1 });
    try {
      env.input.push(request(1, "initialize", {}));
      await waitFor(() => resultFor(env.output, 1) !== undefined);
      env.input.push(request(2, "turn/start", { prompt: "hello" }));
      await waitFor(() => notifications(env.output).some((message) => message["method"] === "fault"));

      const fault = notifications(env.output).find((message) => message["method"] === "fault");
      expect(fault?.["params"]).toMatchObject({ code: "backpressure_overflow", resyncRequired: true });
      expect(notifications(env.output).filter((message) => message["method"] === "fault")).toHaveLength(1);

      env.output.release();
      env.input.push(request(3, "thread/read"));
      await waitFor(() => resultFor(env.output, 3) !== undefined);
      expect(resultFor(env.output, 3)?.["result"]).toBeDefined();
    } finally {
      await env.close();
    }
  }, 30_000);

  it("acks shutdown and stops reading", async () => {
    const env = await setup();
    try {
      env.input.push(request(1, "initialize", {}));
      await waitFor(() => resultFor(env.output, 1) !== undefined);
      env.input.push(request(2, "shutdown"));
      await expect(env.done).resolves.toBe(0);
      expect(resultFor(env.output, 2)?.["result"]).toMatchObject({ status: "shutdown" });
      expect(env.output.lines.every((line) => line.endsWith("\n"))).toBe(true);
    } finally {
      await env.close();
    }
  }, 30_000);
});
