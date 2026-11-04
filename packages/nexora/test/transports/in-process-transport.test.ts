import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentClient, type AgentClientOptions } from "../../src/application/client/agent-client.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { threadId } from "../../src/domain/model.js";
import { InProcessTransport, type TransportEvent } from "../../src/transports/in-process/in-process-transport.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { OpenAiResponsesHttpTransport } from "../../src/adapters/model/openai-responses-http-transport.js";
import { OpenAiResponsesModelProvider } from "../../src/adapters/model/openai-responses-model-provider.js";
import { openProductionThreadProjection } from "../../src/adapters/persistence/production-thread-storage.js";
import { threadJournalSegmentsDirectoryPath } from "../../src/adapters/persistence/state-directory.js";
import { projectDraftEventToNotification } from "../../src/protocol/app-server/notifications.js";
import { projectTransportEventToJsonlV1 } from "../../src/protocol/jsonl/v1/events.js";
import { startFakeSseServer } from "../fakes/fake-sse-server.js";
import { JPEG_IMAGE, PNG_IMAGE, WEBP_IMAGE } from "../fixtures/image-input-fixture.js";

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
    imageInput: false,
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
  it("sends filesystem-backed images over loopback HTTP and rehydrates history after projection-enabled reopen", async () => {
    const stateRoot = tempRoot();
    const workspaceRoot = tempRoot();
    const fixtures = [PNG_IMAGE, JPEG_IMAGE, WEBP_IMAGE];
    const mediaTypes = ["image/png", "image/jpeg", "image/webp"];
    const server = await startFakeSseServer([1, 2].map((index) => ({
      chunks: [
        `data: ${JSON.stringify({ type: "response.created", response: { id: `response-image-${index}` } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_text.done", item_id: `text-image-${index}`, text: "image reply" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.completed", response: { id: `response-image-${index}`, status: "completed" } })}\n\n`,
      ],
    })));
    const projectionUnavailable = vi.fn();
    const open = () => AgentClient.open({
      ...options(stateRoot),
      workspaceRoot,
      enableProjection: true,
      onProjectionUnavailable: projectionUnavailable,
      provider: new OpenAiResponsesModelProvider({
        model: "image-integration-test",
        client: new OpenAiResponsesHttpTransport({ baseUrl: server.baseUrl, apiKey: "dummy-image-key" }),
      }),
    });
    let transport: InProcessTransport | undefined;
    const deliveries: TransportEvent[][] = [];
    try {
      const first = await open();
      transport = new InProcessTransport(first);
      const firstReading = drain(transport);
      expect((await transport.runTurn("compare images", { images: fixtures.map((content) => ({ content })) })).status).toBe("completed");
      const user = first.snapshot()!.modelItems.find((item) => item.type === "user_message")!;
      expect(user.images?.map(({ mediaType, width, height, detail }) => ({ mediaType, width, height, detail }))).toEqual(
        mediaTypes.map((mediaType) => ({ mediaType, width: 1, height: 1, detail: "low" })),
      );
      expect(first.snapshot()!.artifactReferences).toHaveLength(3);
      for (const [index, image] of user.images!.entries()) {
        expect(Object.keys(image).sort()).toEqual(["artifact", "detail", "height", "mediaType", "width"]);
        expect(readFileSync(path.join(stateRoot, image.artifact.relativePath))).toEqual(fixtures[index]);
      }
      await transport.close();
      deliveries.push(await firstReading);

      const second = await open();
      transport = new InProcessTransport(second);
      const secondReading = drain(transport);
      expect(second.snapshot()!.modelItems.find((item) => item.type === "user_message")).toEqual(user);
      expect((await transport.runTurn("follow up without new images")).status).toBe("completed");
      const state = second.snapshot()!;
      expect(state.turns).toHaveLength(2);
      expect(state.artifactReferences).toHaveLength(3);
      await transport.close();
      deliveries.push(await secondReading);
      expect(projectionUnavailable).not.toHaveBeenCalled();

      const projection = await openProductionThreadProjection({ stateRoot, stateDirectoryHooks: testStateDirectoryHooks });
      try {
        const projected = await projection.readThread(second.threadId);
        expect(projected?.state.modelItems).toEqual(state.modelItems);
        expect(projected?.state.artifactReferences).toEqual(state.artifactReferences);
      } finally {
        await projection.close();
      }

      const expectedUser = {
        role: "user",
        content: [
          { type: "input_text", text: "compare images" },
          ...fixtures.map((content, index) => ({ type: "input_image", image_url: `data:${mediaTypes[index]};base64,${content.toString("base64")}`, detail: "low" })),
        ],
      };
      expect(server.requests).toHaveLength(2);
      for (const request of server.requests) {
        expect(request).toMatchObject({ method: "POST", url: "/v1/responses", headers: { authorization: "Bearer dummy-image-key" } });
        const body = JSON.parse(request.body);
        expect(body).toMatchObject({ model: "image-integration-test", stream: true, store: false });
        expect(body.input.filter((item: { role?: string }) => item.role === "user")[0]).toEqual(expectedUser);
        expect(request.body).not.toContain(stateRoot);
      }
      expect(JSON.parse(server.requests[1]!.body).input.filter((item: { role?: string }) => item.role === "user")).toEqual([
        expectedUser,
        { role: "user", content: [{ type: "input_text", text: "follow up without new images" }] },
      ]);

      const segmentRoot = threadJournalSegmentsDirectoryPath(stateRoot, second.threadId);
      const canonicalHistory = JSON.stringify(state) + readdirSync(segmentRoot).map((name) => readFileSync(path.join(segmentRoot, name), "utf8")).join("");
      const publicJson = JSON.stringify(deliveries);
      const jsonl = deliveries.flatMap((items) => items.map((item, index) => projectTransportEventToJsonlV1(item, index + 1)).filter((item) => item !== null));
      const notifications = deliveries.flatMap((items) => items.flatMap((item) => item.kind === "event" ? [projectDraftEventToNotification(item.event, item.sequence, second.threadId)] : []));
      expect(jsonl.some((item) => item.type === "model_item" && item.itemType === "user_message")).toBe(true);
      for (const items of deliveries) {
        expect(items.every((item) => item.kind === "event")).toBe(true);
        expect(items.map((item) => item.sequence)).toEqual(items.map((_, index) => index + 1));
      }
      for (const serialized of [canonicalHistory, publicJson, JSON.stringify(jsonl), JSON.stringify(notifications)]) {
        expect(serialized).not.toContain(stateRoot);
        expect(serialized).not.toContain("data:image/");
        for (const fixture of fixtures) {
          expect(serialized).not.toContain(fixture.toString("base64"));
          expect(serialized).not.toContain(JSON.stringify(fixture));
        }
      }
      for (const serialized of [publicJson, JSON.stringify(jsonl), JSON.stringify(notifications)]) {
        expect(serialized).not.toMatch(/"(?:images|artifact|relativePath|mediaType|base64|content)"/);
        for (const image of user.images!) expect(serialized).not.toContain(image.artifact.hash);
      }
      for (const item of jsonl) {
        const allowedKeys = item.type === "turn"
          ? ["protocol", "v", "seq", "type", "status", "threadId", "turnId"]
          : item.type === "model_item"
            ? ["protocol", "v", "seq", "type", "itemType", "itemId", "turnId", "stepId"]
            : ["protocol", "v", "seq", "type", "itemType", "itemId", "turnId", "textHash"];
        expect(Object.keys(item).every((key) => allowedKeys.includes(key))).toBe(true);
      }
    } finally {
      await transport?.close();
      await server.close();
    }
  }, 30_000);

  it("interrupts an image Turn during asynchronous credential lookup without sending HTTP", async () => {
    const server = await startFakeSseServer([]);
    let started!: () => void;
    let releaseKey!: (value: string) => void;
    const keyStarted = new Promise<void>((resolve) => { started = resolve; });
    const pendingKey = new Promise<string>((resolve) => { releaseKey = resolve; });
    let transport: InProcessTransport | undefined;
    try {
      const client = await AgentClient.open({
        ...options(tempRoot()),
        provider: new OpenAiResponsesModelProvider({
          model: "image-interrupt-test",
          client: new OpenAiResponsesHttpTransport({ baseUrl: server.baseUrl, apiKey: () => { started(); return pendingKey; } }),
        }),
      });
      transport = new InProcessTransport(client);
      const reading = drain(transport);
      const running = transport.runTurn("inspect image", { images: [{ content: PNG_IMAGE }] });
      await keyStarted;
      await transport.interrupt();
      expect((await running).status).toBe("interrupted");
      expect(server.requests).toHaveLength(0);
      releaseKey("dummy-late-key");
      await transport.close();
      const items = await reading;
      expect(items.at(-1)).toMatchObject({ kind: "event", event: { type: "turn", status: "turn.interrupted" } });
      expect(client.snapshot()!.turns.at(-1)?.status).toBe("interrupted");
      expect(server.requests).toHaveLength(0);
    } finally {
      releaseKey("dummy-cleanup-key");
      await transport?.close();
      await server.close();
    }
  }, 30_000);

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
