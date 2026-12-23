import { getEventListeners } from "node:events";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SafeCredentialProvider, defaultCredentialTimeoutMs } from "../../../src/adapters/credentials/safe-credential-provider.js";
import { CredentialProviderError, type CredentialProvider } from "../../../src/ports/credential-provider.js";

import { buildOpenAiResponsesBody } from "../../../src/adapters/model/openai-responses-request.js";
import { parseStepSnapshot, STORED_STEP_SNAPSHOT_LIMITS } from "../../../src/domain/step-snapshot.js";
import { createModelRequest } from "../../../src/ports/model-provider.js";

import { OpenAiResponsesSdkClient } from "../../../src/adapters/model/openai-responses-sdk-client.js";
import type { OpenAiResponsesStreamResponse } from "../../../src/adapters/model/openai-responses-model-provider.js";
import { ModelProviderError } from "../../../src/ports/model-provider.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";
import { startFakeSseServer, type FakeSseScenario, type FakeSseServer } from "../../fakes/fake-sse-server.js";

let server: FakeSseServer | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await server?.close();
  server = undefined;
});

function transport(baseUrl: string, options: Partial<Omit<ConstructorParameters<typeof OpenAiResponsesSdkClient>[0], "credentialProvider" | "credentialRef">> = {}) {
  return new OpenAiResponsesSdkClient({ baseUrl, apiKey: "sk-test", ...options });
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

describe("OpenAiResponsesSdkClient", () => {
  it("checks the complete escaped body before JSON stringify, credential lookup or network IO", async () => {
    const fake = await start([]);
    const base = requestFixture();
    const request = createModelRequest({ ...base, input: [{ ...base.input[0], text: '\u0001\"\\\\世界\ud800' }] });
    const byteLength = Buffer.byteLength(JSON.stringify(buildOpenAiResponsesBody(request)));
    const key = vi.fn(() => "sk-test");
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      const error = await captureFailure(() => transport(fake.baseUrl, { apiKey: key, maxRequestBodyBytes: byteLength - 1 }).stream(request, new AbortController().signal));
      expect(error.failure).toMatchObject({ kind: "protocol", code: "request_body_too_large" });
      expect(stringify).not.toHaveBeenCalled();
      expect(key).not.toHaveBeenCalled();
      expect(fake.requests).toHaveLength(0);
    } finally { stringify.mockRestore(); }
  });

  it("sends ordered low-detail inline images with exact body-size boundary", async () => {
    const fake = await start([{ chunks: [] }]);
    const base = requestFixture();
    const snapshot = parseStepSnapshot({ ...base.snapshot, model: { ...base.snapshot.model, capabilities: { ...base.snapshot.model.capabilities, imageInput: true } } }, STORED_STEP_SNAPSHOT_LIMITS);
    const image = { mediaType: "image/png", width: 1, height: 1, detail: "low", sizeBytes: 1, base64: "AA==" };
    const request = createModelRequest({ ...base, snapshot, input: [{ ...base.input[0], images: [image] }] });
    const expectedBody = JSON.stringify(buildOpenAiResponsesBody(request));
    const response = await transport(fake.baseUrl, { maxRequestBodyBytes: Buffer.byteLength(expectedBody) }).stream(request, new AbortController().signal);
    await collectEvents(response);
    expect(fake.requests[0]?.body).toBe(expectedBody);
    expect(expectedBody).toContain("data:image/png;base64,AA==");
  });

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

  it("appends hosted web_search to the request body only when configured", async () => {
    const fake = await start([{ chunks: [] }, { chunks: [] }]);
    const request = requestFixture();

    await collectEvents(await transport(fake.baseUrl, { hostedWebSearch: true }).stream(request, new AbortController().signal));
    await collectEvents(await transport(fake.baseUrl).stream(request, new AbortController().signal));

    const hostedBody = JSON.parse(fake.requests[0]?.body ?? "{}") as { tools: { type: string }[] };
    expect(hostedBody.tools.at(-1)).toEqual({ type: "web_search" });
    expect(fake.requests[0]?.body).toBe(
      JSON.stringify(buildOpenAiResponsesBody(request, { hostedWebSearch: true })),
    );
    expect(fake.requests[1]?.body).toBe(JSON.stringify(buildOpenAiResponsesBody(request)));
    expect(fake.requests[1]?.body).not.toContain('"web_search"');
  });

  it("passes MiniMax-shaped hosted web_search SSE events through untouched", async () => {
    const fake = await start([
      {
        chunks: [
          'data: {"type":"response.created","response":{"id":"resp-minimax"}}\n\n',
          'data: {"type":"response.web_search_call.searching","item_id":"ws-1","output_index":0}\n\n',
          'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"web_search_call","id":"ws-1","status":"completed","action":{"type":"search","query":"nexora"}}}\n\n',
          'data: {"type":"response.output_text.delta","item_id":"msg-1","delta":"answer"}\n\n',
          'data: {"type":"response.output_text.annotation.added","item_id":"msg-1","annotation":{"type":"url_citation","url":"https://example.invalid","title":"Example"}}\n\n',
          'data: {"type":"response.completed","response":{"id":"resp-minimax","status":"completed","usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6,"tool_usage":{"web_search_call":1}}}}\n\n',
        ],
      },
    ]);

    const response = await transport(fake.baseUrl, { hostedWebSearch: true }).stream(
      requestFixture(),
      new AbortController().signal,
    );
    const events = await collectEvents(response) as readonly { type: string }[];
    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.web_search_call.searching",
      "response.output_item.done",
      "response.output_text.delta",
      "response.output_text.annotation.added",
      "response.completed",
    ]);
    const body = JSON.parse(fake.requests[0]?.body ?? "{}") as { tools: { type: string }[] };
    expect(body.tools).toContainEqual({ type: "web_search" });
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

  it("enforces the raw event budget it derives from the request limits", async () => {
    // 1 neutral event -> a derived budget of 8 * 1 + 64 raw events.
    const base = requestFixture();
    const request = createModelRequest({ ...base, limits: { ...base.limits, maxEvents: 1 } });
    const frames = Array.from({ length: 100 }, () => 'data: {"type":"response.in_progress"}\n\n').join("");
    const fake = await start([{ chunks: [frames] }]);

    const response = await transport(fake.baseUrl).stream(request, new AbortController().signal);

    const error = await captureFailure(() => collectEvents(response));
    expect(error.failure).toMatchObject({
      kind: "output_validation",
      code: "raw_event_limit_exceeded",
    });
  });

  it("surfaces a malformed frame as a model failure instead of leaking the SDK error", async () => {
    // JSON validity of a frame is the SDK's contract now; what stays ours is that
    // nothing reaches the collector as a foreign error type.
    const fake = await start([{ chunks: ["data: not-json\n\n"] }]);

    const response = await transport(fake.baseUrl).stream(requestFixture(), new AbortController().signal);

    const error = await captureFailure(() => collectEvents(response));
    expect(error).toBeInstanceOf(ModelProviderError);
    expect(error.failure).toMatchObject({ kind: "transport", retryable: true });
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

    expect(error.failure).toEqual({ kind: "protocol", code: "credential_missing", requestId: null });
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

  it.each(["resolve", "reject"] as const)("aborts while awaiting a credential without sending image bytes after late %s", async (settlement) => {
    const fake = await start([]);
    const controller = new AbortController();
    const base = requestFixture();
    const snapshot = parseStepSnapshot({ ...base.snapshot, model: { ...base.snapshot.model, capabilities: { ...base.snapshot.model.capabilities, imageInput: true } } }, STORED_STEP_SNAPSHOT_LIMITS);
    const image = { mediaType: "image/png", width: 1, height: 1, detail: "low", sizeBytes: 1, base64: "AA==" };
    const request = createModelRequest({ ...base, snapshot, input: [{ ...base.input[0], images: [image] }] });
    let resolveCredential!: (value: string) => void;
    let rejectCredential!: (reason: Error) => void;
    const credential = new Promise<string>((resolve, reject) => {
      resolveCredential = resolve;
      rejectCredential = reject;
    });
    const apiKey = vi.fn(() => credential);
    const failure = captureFailure(() => transport(fake.baseUrl, { apiKey }).stream(request, controller.signal));
    expect(apiKey).toHaveBeenCalledOnce();

    controller.abort();
    expect((await failure).failure).toEqual({ kind: "aborted" });
    expect(fake.requests).toHaveLength(0);

    if (settlement === "resolve") resolveCredential("sk-test");
    else rejectCredential(new Error("credential lookup failed"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.requests).toHaveLength(0);
  });

  it("keeps synchronous credential failures after cancellation classified as aborted", async () => {
    const fake = await start([]);
    const controller = new AbortController();
    const error = await captureFailure(() => transport(fake.baseUrl, { apiKey: () => {
      controller.abort();
      throw new Error("credential lookup failed");
    } }).stream(requestFixture(), controller.signal));
    expect(error.failure).toEqual({ kind: "aborted" });
    expect(fake.requests).toHaveLength(0);
  });

  it("uses a credential provider per request without invoking status or caching", async () => {
    const fake = await start([{ chunks: [] }, { chunks: [] }]);
    const provider: CredentialProvider = {
      status: vi.fn(() => ({ source: "injected", status: "available", keychain: "unavailable" } as const)),
      resolve: vi.fn().mockResolvedValueOnce("sk-dummy-first").mockResolvedValueOnce("sk-dummy-second"),
    };
    const client = new OpenAiResponsesSdkClient({ baseUrl: fake.baseUrl, credentialProvider: provider });
    const signal = new AbortController().signal;
    await collectEvents(await client.stream(requestFixture(), signal));
    await collectEvents(await client.stream(requestFixture(), signal));
    expect(provider.resolve).toHaveBeenCalledWith("openai", expect.any(AbortSignal));
    expect(provider.resolve).not.toHaveBeenCalledWith("openai", signal);
    expect(provider.resolve).toHaveBeenCalledTimes(2);
    expect(provider.status).not.toHaveBeenCalled();
    expect(fake.requests.map((request) => request.headers.authorization)).toEqual(["Bearer sk-dummy-first", "Bearer sk-dummy-second"]);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("rejects conflicting, missing or malformed credential inputs at construction", () => {
    const credentialProvider = new SafeCredentialProvider({ env: {} });
    for (const options of [
      { apiKey: "sk-dummy", credentialProvider },
      {},
      { apiKey: "sk-dummy", credentialRef: "openai" },
      { credentialProvider, credentialRef: "other" },
      { credentialProvider: null },
      { credentialProvider: {} },
      { apiKey: 42 },
    ]) {
      expect(() => new OpenAiResponsesSdkClient({ baseUrl: "http://127.0.0.1/v1", ...options } as unknown as ConstructorParameters<typeof OpenAiResponsesSdkClient>[0]))
        .toThrow("OpenAI transport rejected the request");
    }
  });

  it.each(["missing", "unavailable", "interaction_required", "denied", "timeout", "invalid", "candidate_failure"] as const)("maps credential %s failures to non-retryable protocol errors with zero HTTP requests", async (code) => {
    const fake = await start([]);
    const credentialProvider = new SafeCredentialProvider({ env: {}, injected: () => { throw new CredentialProviderError(code); } });
    const error = await captureFailure(() => new OpenAiResponsesSdkClient({ baseUrl: fake.baseUrl, credentialProvider, credentialRef: "openai" }).stream(requestFixture(), new AbortController().signal));
    expect(error.failure).toEqual({ kind: "protocol", code: `credential_${code}`, requestId: null });
    expect(error).not.toHaveProperty("cause");
    expect(fake.requests).toHaveLength(0);
  });

  it.each(["sync", "async"] as const)("sanitizes %s legacy callback errors rather than treating them as retryable transport failures", async (mode) => {
    const fake = await start([]);
    const dummySecret = "sk-dummy-secret-never-live";
    const raw = Object.assign(new Error(`lookup failed ${dummySecret}`, { cause: dummySecret }), { code: "ETIMEDOUT" });
    const apiKey = () => { if (mode === "sync") throw raw; return Promise.reject(raw); };
    const error = await captureFailure(() => transport(fake.baseUrl, { apiKey }).stream(requestFixture(), new AbortController().signal));
    expect(error.failure).toEqual({ kind: "protocol", code: "credential_candidate_failure", requestId: null });
    expect(inspect(error)).not.toContain(dummySecret);
    expect(JSON.stringify(error)).not.toContain(dummySecret);
    expect(error).not.toHaveProperty("cause");
    expect(fake.requests).toHaveLength(0);
  });

  it.each(["sk-dummy\nheader", "a".repeat(8_193), "sk-dummy-世界", 42, null])("validates legacy and provider credentials before Node can surface secret-bearing header errors", async (value) => {
    const fake = await start([]);
    const apiKey = (() => value) as () => string;
    const provider = new SafeCredentialProvider({ env: {}, injected: apiKey });
    const clients = [transport(fake.baseUrl, { apiKey }), new OpenAiResponsesSdkClient({ baseUrl: fake.baseUrl, credentialProvider: provider })];
    for (const client of clients) {
      const error = await captureFailure(() => client.stream(requestFixture(), new AbortController().signal));
      expect(error.failure).toEqual({ kind: "protocol", code: "credential_invalid", requestId: null });
      expect(error.message).toBe("OpenAI transport rejected the request");
    }
    expect(fake.requests).toHaveLength(0);
  });

  it.each(["legacy", "provider"] as const)("independently bounds a %s resolver ignoring signal and handles its late rejection without HTTP", async (kind) => {
    const fake = await start([]);
    vi.useFakeTimers();
    let rejectCredential!: (error: Error) => void;
    const candidate = new Promise<string>((_resolve, reject) => { rejectCredential = reject; });
    let sourceSignal!: AbortSignal;
    const resolve = vi.fn((_ref: "openai", signal: AbortSignal) => { sourceSignal = signal; return candidate; });
    const provider: CredentialProvider = { status: () => ({ source: "injected", status: "available", keychain: "unavailable" }), resolve };
    const apiKey = vi.fn(() => candidate);
    const client = kind === "legacy" ? transport(fake.baseUrl, { apiKey }) : new OpenAiResponsesSdkClient({ baseUrl: fake.baseUrl, credentialProvider: provider });
    const controller = new AbortController();
    const rejected = captureFailure(() => client.stream(requestFixture(), controller.signal));
    await vi.advanceTimersByTimeAsync(defaultCredentialTimeoutMs);
    const error = await rejected;
    expect(error.failure).toEqual({ kind: "protocol", code: "credential_timeout", requestId: null });
    if (kind === "provider") {
      expect(resolve).toHaveBeenCalledOnce();
      expect(sourceSignal).not.toBe(controller.signal);
      expect(sourceSignal.aborted).toBe(true);
      expect(sourceSignal.reason).toMatchObject({ code: "timeout" });
      expect(controller.signal.aborted).toBe(false);
    } else expect(apiKey).toHaveBeenCalledOnce();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    rejectCredential(new Error("sk-dummy-secret-never-live"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.requests).toHaveLength(0);
  });

  it.each(["resolve", "reject"] as const)("cancels a custom provider before image bytes escape and handles late %s", async (settlement) => {
    const fake = await start([]);
    const controller = new AbortController();
    let resolveCredential!: (value: string) => void;
    let rejectCredential!: (error: Error) => void;
    const candidate = new Promise<string>((resolve, reject) => { resolveCredential = resolve; rejectCredential = reject; });
    let sourceSignal!: AbortSignal;
    const resolve = vi.fn((_ref: "openai", signal: AbortSignal) => { sourceSignal = signal; return candidate; });
    const provider: CredentialProvider = { status: () => ({ source: "injected", status: "available", keychain: "unavailable" }), resolve };
    const base = requestFixture();
    const snapshot = parseStepSnapshot({ ...base.snapshot, model: { ...base.snapshot.model, capabilities: { ...base.snapshot.model.capabilities, imageInput: true } } }, STORED_STEP_SNAPSHOT_LIMITS);
    const request = createModelRequest({ ...base, snapshot, input: [{ ...base.input[0], images: [{ mediaType: "image/png", width: 1, height: 1, detail: "low", sizeBytes: 1, base64: "AA==" }] }] });
    const rejected = captureFailure(() => new OpenAiResponsesSdkClient({ baseUrl: fake.baseUrl, credentialProvider: provider }).stream(request, controller.signal));
    expect(resolve).toHaveBeenCalledExactlyOnceWith("openai", sourceSignal);
    expect(sourceSignal).not.toBe(controller.signal);
    expect(sourceSignal.aborted).toBe(false);
    controller.abort(new Error("sk-dummy-secret-never-live"));
    expect((await rejected).failure).toEqual({ kind: "aborted" });
    expect(sourceSignal.aborted).toBe(true);
    expect(sourceSignal.reason).toMatchObject({ code: "aborted" });
    expect(inspect(sourceSignal.reason)).not.toContain("sk-dummy-secret-never-live");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    if (settlement === "resolve") resolveCredential("sk-dummy-secret-never-live");
    else rejectCredential(new Error("sk-dummy-secret-never-live"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fake.requests).toHaveLength(0);
  });

  it("checks body limits and pre-aborted signals before a provider can be invoked", async () => {
    const fake = await start([]);
    const resolve = vi.fn(() => Promise.resolve("sk-dummy-secret-never-live"));
    const provider: CredentialProvider = { status: () => ({ source: "injected", status: "available", keychain: "unavailable" }), resolve };
    const client = new OpenAiResponsesSdkClient({ baseUrl: fake.baseUrl, credentialProvider: provider, maxRequestBodyBytes: 8 });
    expect((await captureFailure(() => client.stream(requestFixture(), new AbortController().signal))).failure).toMatchObject({ kind: "protocol", code: "request_body_too_large" });
    const controller = new AbortController();
    controller.abort();
    expect((await captureFailure(() => client.stream(requestFixture(), controller.signal))).failure).toEqual({ kind: "aborted" });
    expect(resolve).not.toHaveBeenCalled();
    expect(fake.requests).toHaveLength(0);
  });

  it("maps credential-level aborts directly to the original model abort kind", async () => {
    const fake = await start([]);
    const injected = () => { throw new CredentialProviderError("aborted"); };
    const credentialProvider = new SafeCredentialProvider({ env: {}, injected });
    const error = await captureFailure(() => new OpenAiResponsesSdkClient({ baseUrl: fake.baseUrl, credentialProvider }).stream(requestFixture(), new AbortController().signal));
    expect(error.failure).toEqual({ kind: "aborted" });
    expect(fake.requests).toHaveLength(0);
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
