import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  AnthropicMessagesModelProvider,
  AnthropicMessagesSdkClient,
} from "../../../src/adapters/model/anthropic-messages-model-provider.js";
import type { ModelStreamEvent } from "../../../src/ports/model-provider.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function messagesServer(): Promise<{
  readonly baseUrl: string;
  readonly requests: Array<{ readonly url: string; readonly headers: Record<string, string | string[] | undefined>; readonly body: string }>;
}> {
  const requests: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      response.writeHead(200, { "content-type": "text/event-stream", "request-id": "req-anthropic" });
      const events: Array<[string, unknown]> = [
        ["message_start", { type: "message_start", message: { id: "msg-wire", usage: { input_tokens: 4 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }],
      ];
      for (const [event, data] of events) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      response.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  // The Anthropic SDK appends `/v1/messages` itself, so the base URL is the
  // site root rather than an OpenAI-style `/v1` prefix.
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

describe("Anthropic Messages wire", () => {
  it("streams a real SSE response through the SDK client", async () => {
    const fake = await messagesServer();
    const provider = new AnthropicMessagesModelProvider({
      id: "anthropic",
      model: "claude-sonnet",
      client: new AnthropicMessagesSdkClient({ baseUrl: fake.baseUrl, apiKey: "sk-ant-fixture" }),
    });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.sample(requestFixture(), new AbortController().signal)) events.push(event);

    expect(events).toEqual([
      { type: "response.started", responseId: "msg-wire", requestId: "req-anthropic" },
      { type: "output_text.delta", providerItemId: "msg-wire-text-0", delta: "hi" },
      { type: "output_text.done", providerItemId: "msg-wire-text-0", text: "hi" },
      {
        type: "usage",
        usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5, cachedInputTokens: null, reasoningOutputTokens: null },
        serviceTier: null,
      },
      { type: "response.completed", responseId: "msg-wire" },
    ]);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.url).toBe("/v1/messages");
    // The SDK chooses the header name; what matters is that the key travels.
    const sent = JSON.stringify(fake.requests[0]!.headers);
    expect(sent).toContain("sk-ant-fixture");
    expect(JSON.parse(fake.requests[0]!.body)).toMatchObject({ model: "claude-sonnet", stream: true });
  }, 20_000);
});
