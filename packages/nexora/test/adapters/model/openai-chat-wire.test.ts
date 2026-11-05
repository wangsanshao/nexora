import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  OpenAiChatModelProvider,
  OpenAiChatSdkClient,
} from "../../../src/adapters/model/openai-chat-model-provider.js";
import type { ModelStreamEvent } from "../../../src/ports/model-provider.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** Minimal chat-completions SSE endpoint that records the request it received. */
async function chatServer(options: { readonly status?: number } = {}): Promise<{
  readonly baseUrl: string;
  readonly requests: Array<{ readonly url: string; readonly authorization: string | undefined; readonly body: string }>;
}> {
  const requests: Array<{ url: string; authorization: string | undefined; body: string }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        url: request.url ?? "",
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (options.status !== undefined) {
        response.writeHead(options.status, { "content-type": "application/json", "x-request-id": "req-error" });
        response.end(JSON.stringify({ error: { code: "invalid_request_error" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "req-wire" });
      const frames = [
        { id: "chat-wire", choices: [{ delta: { role: "assistant", content: "hi " }, finish_reason: null }] },
        { id: "chat-wire", choices: [{ delta: { content: "there" }, finish_reason: "stop" }] },
        { id: "chat-wire", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
      ];
      for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

describe("OpenAI Chat Completions wire", () => {
  it("streams a real SSE response through the SDK client", async () => {
    const fake = await chatServer();
    const provider = new OpenAiChatModelProvider({
      id: "gateway",
      model: "chat-model",
      client: new OpenAiChatSdkClient({ baseUrl: fake.baseUrl, apiKey: "sk-chat-fixture" }),
      capabilities: { imageInput: false },
    });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.sample(requestFixture(), new AbortController().signal)) events.push(event);

    expect(events).toEqual([
      { type: "response.started", responseId: "chat-wire", requestId: "req-wire" },
      { type: "output_text.delta", providerItemId: "chat-wire-text", delta: "hi " },
      { type: "output_text.delta", providerItemId: "chat-wire-text", delta: "there" },
      { type: "output_text.done", providerItemId: "chat-wire-text", text: "hi there" },
      {
        type: "usage",
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, cachedInputTokens: null, reasoningOutputTokens: null },
        serviceTier: null,
      },
      { type: "response.completed", responseId: "chat-wire" },
    ]);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe("/v1/chat/completions");
    expect(fake.requests[0]!.authorization).toBe("Bearer sk-chat-fixture");
    expect(JSON.parse(fake.requests[0]!.body)).toMatchObject({ model: "chat-model", stream: true });
  }, 20_000);

  it("maps a non-2xx response to an http failure with the provider code", async () => {
    const fake = await chatServer({ status: 400 });
    const provider = new OpenAiChatModelProvider({
      id: "gateway",
      model: "chat-model",
      client: new OpenAiChatSdkClient({ baseUrl: fake.baseUrl, apiKey: "sk-chat-fixture" }),
    });

    const error = await (async () => {
      try {
        for await (const _event of provider.sample(requestFixture(), new AbortController().signal)) {
          // drain
        }
      } catch (caught) {
        return caught as { failure: unknown };
      }
      throw new Error("expected a failure");
    })();

    expect(error.failure).toMatchObject({ kind: "http", status: 400, retryable: false, requestId: "req-error" });
  }, 20_000);
});
