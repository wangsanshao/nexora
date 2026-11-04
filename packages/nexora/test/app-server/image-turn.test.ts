import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient } from "../../src/application/client/agent-client.js";
import { ApprovalQueue } from "../../src/application/approval/approval-queue.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { AppServer } from "../../src/app-server/server.js";
import { threadId } from "../../src/domain/model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { JPEG_IMAGE, PNG_IMAGE } from "../fixtures/image-input-fixture.js";
import { InputFeed, OutputSink, request, waitFor } from "./harness.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-app-server-image-"));
  roots.push(root);
  return root;
}

function modelWith(images: boolean): ResolvedModel {
  return {
    provider: "scripted",
    model: images ? "image-model" : "text-model",
    capabilities: {
      toolCalls: false,
      parallelToolCalls: false,
      reasoningSummaries: false,
      providerOpaqueState: false,
      structuredOutput: false,
      imageInput: images,
    },
    opaqueStateCompatibilityKey: null,
  };
}

function recordingProvider(images: boolean): { readonly provider: ModelProvider; readonly requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      id: "scripted",
      async resolveModel() {
        return modelWith(images);
      },
      sample(input: ModelRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(input);
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "response.started", responseId: "response-1", requestId: "request-1" } satisfies ModelStreamEvent;
            yield { type: "output_text.done", providerItemId: "provider-text-1", text: "seen" } satisfies ModelStreamEvent;
            yield { type: "response.completed", responseId: "response-1" } satisfies ModelStreamEvent;
          },
        };
      },
    },
  };
}

interface Setup {
  readonly input: InputFeed;
  readonly output: OutputSink;
  readonly client: AgentClient;
  readonly requests: ModelRequest[];
  readonly done: Promise<number>;
  close(): Promise<void>;
}

async function setup(options: { readonly images: boolean }): Promise<Setup> {
  const stateRoot = tempRoot();
  const approvals = new ApprovalQueue();
  const recording = recordingProvider(options.images);
  const client = await AgentClient.open({
    stateRoot,
    threadId: threadId("thread-app-server-image-1"),
    workspaceRoot: stateRoot,
    provider: recording.provider,
    tools: new ToolRegistry(),
    approvalResolver: approvals.resolver,
    modelName: options.images ? "image-model" : "text-model",
    configRevision: "config-1",
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "app-server-image",
  });
  const input = new InputFeed();
  const output = new OutputSink();
  const server = new AppServer({
    client,
    openThread: async () => client,
    approval: approvals,
    stdin: input,
    stdout: output as unknown as NodeJS.WritableStream,
    stderr: { write: () => undefined },
  });
  const done = server.run();
  return {
    input,
    output,
    client,
    requests: recording.requests,
    done,
    async close() {
      input.end();
      await done.catch(() => undefined);
    },
  };
}

function resultFor(output: OutputSink, id: number): Record<string, unknown> | undefined {
  return output.messages().find((message) => message["id"] === id);
}

async function rpc(env: Setup, id: number, method: string, params?: unknown): Promise<Record<string, unknown> | undefined> {
  env.input.push(request(id, method, params));
  await waitFor(() => resultFor(env.output, id) !== undefined);
  return resultFor(env.output, id);
}

function base64(bytes: Buffer): string {
  return bytes.toString("base64");
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A structurally valid PNG padded with an ancillary text chunk. */
function paddedPng(totalBytes: number): Buffer {
  const data = Buffer.concat([Buffer.from("Comment\0"), Buffer.alloc(Math.max(1, totalBytes - PNG_IMAGE.byteLength - 20), 0x61)]);
  const body = Buffer.concat([Buffer.from("tEXt"), data]);
  const chunk = Buffer.alloc(12 + data.byteLength);
  chunk.writeUInt32BE(data.byteLength, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), 8 + data.byteLength);
  return Buffer.concat([PNG_IMAGE.subarray(0, 33), chunk, PNG_IMAGE.subarray(33)]);
}

describe("AppServer image turns", () => {
  it("accepts an image-only turn and forwards ordered bytes to the provider", async () => {
    const env = await setup({ images: true });
    try {
      expect(await rpc(env, 1, "initialize", { protocolRevision: 1 })).not.toHaveProperty("error");
      expect(await rpc(env, 2, "turn/start", {
        prompt: " ",
        images: [{ dataBase64: base64(JPEG_IMAGE) }, { dataBase64: base64(PNG_IMAGE) }],
      })).toMatchObject({ result: { accepted: true } });

      await waitFor(() => env.client.snapshot()?.turns.at(-1)?.status === "completed");
      expect(env.requests).toHaveLength(1);
      const user = env.requests[0]!.input.find((item) => item.type === "user_message");
      expect(user).toMatchObject({ type: "user_message", text: "" });
      if (user?.type !== "user_message") throw new Error("missing user message");
      expect(user.images?.map((image) => image.base64)).toEqual([base64(JPEG_IMAGE), base64(PNG_IMAGE)]);
      expect(user.images?.map((image) => image.mediaType)).toEqual(["image/jpeg", "image/png"]);
    } finally {
      await env.close();
    }
  }, 20_000);

  it("accepts a full image budget whose encoded line exceeds the former 1 MiB limit", async () => {
    const env = await setup({ images: true });
    try {
      await rpc(env, 1, "initialize", { protocolRevision: 1 });
      const image = paddedPng(250_000);
      const payload = Array.from({ length: 4 }, () => ({ dataBase64: base64(image) }));
      expect(JSON.stringify({ prompt: "describe", images: payload }).length).toBeGreaterThan(1_048_576);

      expect(await rpc(env, 2, "turn/start", { prompt: "describe", images: payload })).toMatchObject({ result: { accepted: true } });
      await waitFor(() => env.client.snapshot()?.turns.at(-1)?.status === "completed");
      const user = env.requests[0]?.input.find((item) => item.type === "user_message");
      expect(user?.type === "user_message" ? user.images?.length : 0).toBe(4);
    } finally {
      await env.close();
    }
  }, 20_000);

  it("rejects malformed base64 before a Turn exists", async () => {
    const env = await setup({ images: true });
    try {
      await rpc(env, 1, "initialize", { protocolRevision: 1 });
      for (const [index, data] of ["not base64!", "AAAA=", "A".repeat(4) + " ", ""].entries()) {
        const response = await rpc(env, index + 2, "turn/start", { prompt: "describe", images: [{ dataBase64: data }] });
        expect(response?.["error"]).toMatchObject({ code: -32602 });
      }
      expect(env.client.snapshot()?.turns ?? []).toHaveLength(0);
      expect(env.requests).toHaveLength(0);
    } finally {
      await env.close();
    }
  }, 20_000);

  it("rejects non-image bytes, too many images and an empty image list", async () => {
    const env = await setup({ images: true });
    try {
      await rpc(env, 1, "initialize", { protocolRevision: 1 });
      const notAnImage = await rpc(env, 2, "turn/start", {
        prompt: "describe",
        images: [{ dataBase64: Buffer.from("plain text, not an image").toString("base64") }],
      });
      expect(notAnImage?.["error"]).toMatchObject({ code: -32602, message: "images must be static PNG, JPEG or WebP within limits" });

      const many = Array.from({ length: 5 }, () => ({ dataBase64: base64(PNG_IMAGE) }));
      expect((await rpc(env, 3, "turn/start", { prompt: "describe", images: many }))?.["error"]).toMatchObject({ code: -32602 });

      expect((await rpc(env, 4, "turn/start", { prompt: "describe", images: [] }))?.["error"]).toMatchObject({ code: -32602 });
      expect((await rpc(env, 5, "turn/start", { prompt: "", images: [] }))?.["error"]).toMatchObject({ code: -32602 });
      expect(env.client.snapshot()?.turns ?? []).toHaveLength(0);
      expect(env.requests).toHaveLength(0);
    } finally {
      await env.close();
    }
  }, 20_000);

  it("refuses images for a model without image capability", async () => {
    const env = await setup({ images: false });
    try {
      await rpc(env, 1, "initialize", { protocolRevision: 1 });
      const response = await rpc(env, 2, "turn/start", { prompt: "describe", images: [{ dataBase64: base64(PNG_IMAGE) }] });
      expect(response?.["error"]).toMatchObject({ data: { code: "image_input_not_supported" } });
      expect(env.client.snapshot()?.turns ?? []).toHaveLength(0);
      expect(env.requests).toHaveLength(0);
    } finally {
      await env.close();
    }
  }, 20_000);
});
