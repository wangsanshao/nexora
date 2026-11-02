import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient, type AgentClientOptions } from "../../src/application/client/agent-client.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { threadId } from "../../src/domain/model.js";
import { InProcessTransport, type TransportEvent } from "../../src/transports/in-process/in-process-transport.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-transport-"));
  roots.push(root);
  return root;
}

const resolvedModel: ResolvedModel = {
  provider: "scripted",
  model: "transport-test",
  capabilities: {
    toolCalls: false,
    parallelToolCalls: false,
    reasoningSummaries: false,
    providerOpaqueState: false,
    structuredOutput: false,
  },
  opaqueStateCompatibilityKey: null,
};

function textProvider(text: string): ModelProvider {
  return {
    id: "scripted",
    async resolveModel() {
      return resolvedModel;
    },
    sample(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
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

function options(stateRoot: string): AgentClientOptions {
  return {
    stateRoot,
    threadId: threadId("thread-transport"),
    workspaceRoot: stateRoot,
    provider: textProvider("hello from transport"),
    tools: new ToolRegistry(),
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "transport-test",
  };
}

async function drain(transport: InProcessTransport): Promise<TransportEvent[]> {
  const items: TransportEvent[] = [];
  for await (const item of transport.events()) {
    items.push(item);
  }
  return items;
}

describe("InProcessTransport", () => {
  it("delivers gap-free durable events in commit order", async () => {
    const client = await AgentClient.open(options(tempRoot()));
    const transport = new InProcessTransport(client);
    const reading = drain(transport);
    try {
      const result = await transport.runTurn("hi");
      expect(result.status).toBe("completed");
      await transport.close();
      const items = await reading;

      expect(items.length).toBeGreaterThan(2);
      expect(items.map((item) => item.sequence)).toEqual(items.map((_, index) => index + 1));
      expect(items.every((item) => item.kind === "event")).toBe(true);
      const first = items[0]!;
      const last = items.at(-1)!;
      expect(first.kind === "event" && first.event.type === "turn" && first.event.status === "turn.queued").toBe(true);
      expect(last.kind === "event" && last.event.type === "turn" && last.event.status === "turn.completed").toBe(true);
    } finally {
      await transport.close();
    }
  }, 30_000);

  it("faults explicitly instead of dropping events for a slow consumer", async () => {
    const client = await AgentClient.open(options(tempRoot()));
    const transport = new InProcessTransport(client, { maxBufferedEvents: 1 });
    try {
      await transport.runTurn("hi");
      const items = await drain(transport);

      expect(items[0]?.kind).toBe("event");
      expect(items.at(-1)).toEqual({
        kind: "fault",
        sequence: 2,
        code: "backpressure_overflow",
        resyncRequired: true,
      });
      expect(items.filter((item) => item.kind === "fault")).toHaveLength(1);
    } finally {
      await transport.close();
    }
  }, 30_000);

  it("keeps the Turn and durable state progressing while the surface drains slowly", async () => {
    const client = await AgentClient.open(options(tempRoot()));
    const transport = new InProcessTransport(client, { maxBufferedEvents: 2 });
    const seen: TransportEvent[] = [];
    const reading = (async () => {
      for await (const item of transport.events()) {
        seen.push(item);
        // A slow surface yields instead of blocking the event loop.
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    try {
      const result = await transport.runTurn("hi");

      // The Turn committed without waiting for the consumer to catch up.
      expect(result.status).toBe("completed");
      expect(client.snapshot()?.turns.at(-1)?.status).toBe("completed");

      await transport.close();
      await reading;
      expect(seen.some((item) => item.kind === "fault")).toBe(true);
    } finally {
      await transport.close();
    }
  }, 30_000);

  it("ends the stream after buffered events on close", async () => {
    const client = await AgentClient.open(options(tempRoot()));
    const transport = new InProcessTransport(client);
    await transport.runTurn("hi");
    await transport.close();

    const items = await drain(transport);
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.kind === "event")).toBe(true);
  }, 30_000);

  it("rejects a second concurrent consumer", async () => {
    const client = await AgentClient.open(options(tempRoot()));
    const transport = new InProcessTransport(client);
    try {
      transport.events();
      expect(() => transport.events()).toThrow("single event consumer");
    } finally {
      await transport.close();
    }
  }, 30_000);

  it("forwards advisory deltas only while a subscriber exists", async () => {
    const client = await AgentClient.open(options(tempRoot()));
    const transport = new InProcessTransport(client);
    const deltas: string[] = [];
    const unsubscribe = transport.onDelta((delta) => deltas.push(delta.delta));
    try {
      await transport.runTurn("hi");
      expect(deltas.join("")).toBe("hello from transport");

      unsubscribe();
      await transport.runTurn("again");
      expect(deltas.join("")).toBe("hello from transport");
    } finally {
      await transport.close();
    }
  }, 30_000);

  it("rejects a non-positive buffer limit", async () => {
    const client = await AgentClient.open(options(tempRoot()));
    try {
      expect(() => new InProcessTransport(client, { maxBufferedEvents: 0 })).toThrow("maxBufferedEvents");
    } finally {
      await client.close();
    }
  }, 30_000);
});
