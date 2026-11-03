import { afterEach, describe, expect, it } from "vitest";

import { OpenAiResponsesHttpTransport } from "../../../src/adapters/model/openai-responses-http-transport.js";
import type { OpenAiResponsesStreamResponse } from "../../../src/adapters/model/openai-responses-model-provider.js";
import { ModelProviderError } from "../../../src/ports/model-provider.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";
import { startFakeSseServer, type FakeSseScenario, type FakeSseServer } from "../../fakes/fake-sse-server.js";

let server: FakeSseServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

function transport(baseUrl: string, options: Partial<ConstructorParameters<typeof OpenAiResponsesHttpTransport>[0]> = {}) {
  return new OpenAiResponsesHttpTransport({ baseUrl, apiKey: "sk-test", ...options });
}

async function collectEvents(response: OpenAiResponsesStreamResponse): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of response.events) events.push(event);
  return events;
}

async function captureFailure(run: () => Promise<unknown>): Promise<ModelProviderError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(ModelProviderError);
    return error as ModelProviderError;
  }
  throw new Error("expected a ModelProviderError");
}

async function start(scenarios: readonly FakeSseScenario[]): Promise<FakeSseServer> {
  server = await startFakeSseServer(scenarios);
  return server;
}

describe("OpenAiResponsesHttpTransport", () => {
  it("streams parsed events and exposes the request id", async () => {
    const fake = await start([
      {
        headers: { "x-request-id": "req-1" },
        chunks: [
          'data: {"type":"response.created","response":{"id":"resp-1"}}\n\n',
          'data: {"type":"response.completed","response":{"id":"resp-1","status":"completed"}}\n\n',
        ],
      },
    ]);

    const response = await transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal);

    expect(response.status).toBe(200);
    expect(response.requestId).toBe("req-1");
    expect(response.retryAfterMs).toBeNull();
    expect(await collectEvents(response)).toEqual([
      { type: "response.created", response: { id: "resp-1" } },
      { type: "response.completed", response: { id: "resp-1", status: "completed" } },
    ]);
    const [captured] = fake.requests;
    expect(captured?.method).toBe("POST");
    expect(captured?.url).toBe("/v1/responses");
    expect(captured?.headers.authorization).toBe("Bearer sk-test");
    expect(captured?.headers.accept).toBe("text/event-stream");
    expect(JSON.parse(captured?.body ?? "{}")).toMatchObject({
      model: "scripted-model",
      stream: true,
      store: false,
    });
  });

  it("falls back to alternate request id headers and drops unsafe values", async () => {
    const fake = await start([
      { headers: { "x-request-id": 'bad"value', "openai-request-id": "req-fallback" }, chunks: [] },
    ]);

    const response = await transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal);

    expect(response.requestId).toBe("req-fallback");
  });

  it("classifies a rate limit with its retry hint", async () => {
    const fake = await start([
      {
        status: 429,
        headers: { "x-request-id": "req-429", "retry-after": "2" },
        chunks: ['{"error":{"code":"rate_limit_exceeded","message":"slow down"}}'],
      },
    ]);

    const error = await captureFailure(() =>
      transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal),
    );

    expect(error.failure).toEqual({
      kind: "http",
      status: 429,
      retryable: true,
      requestId: "req-429",
      providerCode: "rate_limit_exceeded",
      retryAfterMs: 2_000,
    });
    expect(error.message).toBe("OpenAI HTTP error");
  });

  it("keeps client errors non-retryable", async () => {
    const fake = await start([{ status: 401, chunks: ['{"error":{"code":"invalid_api_key"}}'] }]);

    const error = await captureFailure(() =>
      transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal),
    );

    expect(error.failure).toEqual({
      kind: "http",
      status: 401,
      retryable: false,
      requestId: "req-default",
      providerCode: "invalid_api_key",
    });
  });

  it("reports a context-length rejection through the provider code", async () => {
    const fake = await start([
      { status: 400, chunks: ['{"error":{"code":"context_length_exceeded"}}'] },
    ]);

    const error = await captureFailure(() =>
      transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal),
    );

    expect(error.failure).toMatchObject({
      kind: "http",
      status: 400,
      retryable: false,
      providerCode: "context_length_exceeded",
    });
  });

  it("never follows a redirect", async () => {
    const fake = await start([{ status: 302, headers: { location: "https://example.invalid" }, chunks: [] }]);

    const error = await captureFailure(() =>
      transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal),
    );

    expect(error.failure).toMatchObject({ kind: "http", status: 302, retryable: false });
    expect(fake.requests).toHaveLength(1);
  });

  it("rejects a response that is not an event stream", async () => {
    const fake = await start([{ omitContentType: true, chunks: ['{"ok":true}'] }]);

    const error = await captureFailure(() =>
      transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal),
    );

    expect(error.failure).toEqual({
      kind: "protocol",
      code: "unexpected_content_type",
      requestId: null,
    });
  });

  it("rejects a frame beyond the derived cap", async () => {
    const fake = await start([{ chunks: [`data: ${"a".repeat(70_000)}\n\n`] }]);

    const response = await transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal);

    const error = await captureFailure(() => collectEvents(response));
    expect(error.failure).toMatchObject({
      kind: "output_validation",
      code: "raw_frame_bytes_exceeded",
      requestId: "req-default",
    });
  });

  it("fails closed on malformed JSON frames", async () => {
    const fake = await start([{ chunks: ["data: not-json\n\n"] }]);

    const response = await transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal);

    const error = await captureFailure(() => collectEvents(response));
    expect(error.failure).toEqual({ kind: "protocol", code: "invalid_openai_event", requestId: null });
  });

  it("times out an idle body", async () => {
    const fake = await start([{ chunks: ["data: {}\n\n"], holdOpenMs: 500 }]);

    const response = await transport(fake.baseUrl, { timeouts: { idleBodyMs: 50 } }).stream(
      requestFixture(),
      new AbortController().signal,
    );

    const error = await captureFailure(() => collectEvents(response));
    expect(error.failure).toEqual({ kind: "timeout", requestId: null });
  }, 10_000);

  it("aborts an in-flight stream", async () => {
    const fake = await start([{ holdOpenMs: 300 }]);
    const controller = new AbortController();

    const response = await transport(fake.baseUrl).stream(requestFixture(), controller.signal);
    controller.abort();

    const error = await captureFailure(() => collectEvents(response));
    expect(error.failure).toEqual({ kind: "aborted" });
  }, 10_000);

  it("rejects an oversized request body before sending it", async () => {
    const fake = await start([{ chunks: [] }]);

    const error = await captureFailure(() =>
      transport(fake.baseUrl, { maxRequestBodyBytes: 8 }).stream(
        requestFixture(),
        new AbortController().signal,
      ),
    );

    expect(error.failure).toEqual({
      kind: "protocol",
      code: "request_body_too_large",
      requestId: null,
    });
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses to send without a credential", async () => {
    const fake = await start([{ chunks: [] }]);

    const error = await captureFailure(() =>
      transport(fake.baseUrl, { apiKey: "" }).stream(requestFixture(), new AbortController().signal),
    );

    expect(error.failure).toEqual({ kind: "protocol", code: "missing_api_key", requestId: null });
    expect(fake.requests).toHaveLength(0);
  });

  it("rejects unsafe base URLs and header overrides", async () => {
    expect(() => transport("file:///tmp/x")).toThrow(ModelProviderError);
    expect(() => transport("https://user:pass@example.test/v1")).toThrow(ModelProviderError);
    expect(() => transport("https://example.test/v1?key=1")).toThrow(ModelProviderError);
    expect(() => transport("https://example.test/v1", { headers: { authorization: "x" } })).toThrow(
      ModelProviderError,
    );
  });

  it("reports an aborted signal before opening a connection", async () => {
    const fake = await start([{ chunks: [] }]);
    const controller = new AbortController();
    controller.abort();

    const error = await captureFailure(() =>
      transport(fake.baseUrl).stream(requestFixture(), controller.signal),
    );

    expect(error.failure).toEqual({ kind: "aborted" });
  });
});
