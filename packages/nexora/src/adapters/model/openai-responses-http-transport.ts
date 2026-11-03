import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";

import { deepFreeze } from "../../domain/json-value.js";
import { ModelProviderError, type ModelRequest } from "../../ports/model-provider.js";
import {
  openAiHttpFailure,
  openAiMaxErrorBodyBytes,
  parseOpenAiErrorEnvelope,
  readRetryAfterMs,
  sanitizeProviderCode,
  sanitizeRequestId,
} from "./openai-responses-error.js";
import type {
  OpenAiResponsesRawEvent,
  OpenAiResponsesStreamClient,
  OpenAiResponsesStreamResponse,
} from "./openai-responses-model-provider.js";
import { buildOpenAiResponsesBody } from "./openai-responses-request.js";
import { deriveOpenAiRawLimits, readSseEvents } from "./openai-responses-sse.js";

export interface OpenAiResponsesTimeouts {
  readonly connectMs: number;
  readonly responseHeadMs: number;
  readonly idleBodyMs: number;
  readonly totalMs: number;
}

export const defaultOpenAiResponsesTimeouts: OpenAiResponsesTimeouts = deepFreeze({
  connectMs: 10_000,
  responseHeadMs: 30_000,
  idleBodyMs: 120_000,
  totalMs: 600_000,
});

export interface OpenAiResponsesHttpTransportOptions {
  /** Base URL such as `https://api.openai.com/v1`; must be http(s) with no query. */
  readonly baseUrl: string;
  /** Resolved per request so a credential provider can rotate without a rebuild. */
  readonly apiKey: string | (() => string | Promise<string>);
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeouts?: Partial<OpenAiResponsesTimeouts>;
  readonly maxRequestBodyBytes?: number;
  readonly maxErrorBodyBytes?: number;
  readonly userAgent?: string;
  readonly now?: () => number;
}

const defaultMaxRequestBodyBytes = 4 * 1024 * 1024;
const requestIdHeaders = ["x-request-id", "openai-request-id", "request-id"] as const;
const forbiddenHeaderNames = new Set(["authorization", "host", "content-length"]);

interface OpenConnection {
  readonly request: ClientRequest;
  readonly response: IncomingMessage;
}

/**
 * A zero-dependency OpenAI Responses transport.
 *
 * `node:https` is used instead of the global `fetch` on purpose: it exposes the
 * raw byte stream before decoding, lets each phase have its own deadline (so a
 * silent reasoning model is not mistaken for a dead connection), never follows
 * redirects, and gives one request object that can be destroyed idempotently.
 */
export class OpenAiResponsesHttpTransport implements OpenAiResponsesStreamClient {
  readonly #url: URL;
  readonly #apiKey: string | (() => string | Promise<string>);
  readonly #headers: Readonly<Record<string, string>>;
  readonly #timeouts: OpenAiResponsesTimeouts;
  readonly #maxRequestBodyBytes: number;
  readonly #maxErrorBodyBytes: number;
  readonly #userAgent: string;
  readonly #now: () => number;

  constructor(options: OpenAiResponsesHttpTransportOptions) {
    const base = new URL(options.baseUrl);
    if (base.protocol !== "http:" && base.protocol !== "https:") {
      throw protocolFailure("invalid_base_url");
    }
    if (base.username.length > 0 || base.password.length > 0 || base.search.length > 0 || base.hash.length > 0) {
      throw protocolFailure("invalid_base_url");
    }
    const extraHeaders = options.headers ?? {};
    for (const name of Object.keys(extraHeaders)) {
      if (forbiddenHeaderNames.has(name.toLowerCase())) {
        throw protocolFailure("invalid_transport_option");
      }
    }
    this.#url = new URL(`${base.pathname.replace(/\/+$/, "")}/responses`, base);
    this.#apiKey = options.apiKey;
    this.#headers = extraHeaders;
    this.#timeouts = { ...defaultOpenAiResponsesTimeouts, ...options.timeouts };
    this.#maxRequestBodyBytes = options.maxRequestBodyBytes ?? defaultMaxRequestBodyBytes;
    this.#maxErrorBodyBytes = options.maxErrorBodyBytes ?? openAiMaxErrorBodyBytes;
    this.#userAgent = options.userAgent ?? "nexora";
    this.#now = options.now ?? Date.now;
  }

  async stream(request: ModelRequest, signal: AbortSignal): Promise<OpenAiResponsesStreamResponse> {
    if (signal.aborted) throw abortedFailure();
    const body = Buffer.from(JSON.stringify(buildOpenAiResponsesBody(request)), "utf8");
    if (body.length > this.#maxRequestBodyBytes) {
      throw protocolFailure("request_body_too_large");
    }
    const apiKey = await this.#resolveApiKey();
    const connection = await this.#open(body, apiKey, signal);
    return this.#toStreamResponse(connection, request, signal);
  }

  async #resolveApiKey(): Promise<string> {
    const value = typeof this.#apiKey === "string" ? this.#apiKey : await this.#apiKey();
    if (value.length === 0) throw protocolFailure("missing_api_key");
    return value;
  }

  #open(body: Buffer, apiKey: string, signal: AbortSignal): Promise<OpenConnection> {
    const requestImpl = this.#url.protocol === "https:" ? httpsRequest : httpRequest;
    const options: RequestOptions = {
      method: "POST",
      agent: false,
      headers: {
        ...this.#headers,
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "text/event-stream",
        "accept-encoding": "identity",
        "content-length": String(body.length),
        "user-agent": this.#userAgent,
      },
    };

    return new Promise<OpenConnection>((resolve, reject) => {
      let settled = false;
      const request = requestImpl(this.#url, options);
      const headTimer = setTimeout(() => {
        fail(timeoutFailure());
        request.destroy();
      }, this.#timeouts.responseHeadMs);
      const connectTimer = setTimeout(() => {
        fail(timeoutFailure());
        request.destroy();
      }, this.#timeouts.connectMs);

      const onAbort = (): void => {
        fail(abortedFailure());
        request.destroy();
      };

      const cleanup = (): void => {
        clearTimeout(headTimer);
        clearTimeout(connectTimer);
        signal.removeEventListener("abort", onAbort);
        request.removeListener("error", onError);
      };

      const fail = (error: ModelProviderError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const onError = (error: Error): void => {
        fail(classifyNodeError(error, signal));
      };

      signal.addEventListener("abort", onAbort, { once: true });
      request.on("error", onError);
      request.on("socket", (socket) => {
        if (!socket.connecting) {
          clearTimeout(connectTimer);
          return;
        }
        socket.once("connect", () => clearTimeout(connectTimer));
      });
      request.on("response", (response) => {
        if (settled) {
          response.destroy();
          return;
        }
        settled = true;
        cleanup();
        resolve({ request, response });
      });
      request.end(body);
    });
  }

  async #toStreamResponse(
    connection: OpenConnection,
    request: ModelRequest,
    signal: AbortSignal,
  ): Promise<OpenAiResponsesStreamResponse> {
    const { request: clientRequest, response } = connection;
    const status = response.statusCode ?? 0;
    const requestId = readRequestId(response);
    const retryAfterMs = readRetryAfterMs(headerValue(response, "retry-after"), this.#now());

    if (status < 200 || status >= 300) {
      const body = await readBoundedBody(response, this.#maxErrorBodyBytes, this.#timeouts.idleBodyMs);
      const envelope = parseOpenAiErrorEnvelope(body);
      throw new ModelProviderError(
        "OpenAI HTTP error",
        openAiHttpFailure({
          status,
          requestId,
          providerCode: sanitizeProviderCode(envelope.code) ?? sanitizeProviderCode(envelope.type),
          retryAfterMs,
        }),
      );
    }

    const contentType = headerValue(response, "content-type");
    if (contentType === null || !contentType.toLowerCase().startsWith("text/event-stream")) {
      response.destroy();
      throw protocolFailure("unexpected_content_type");
    }

    return {
      status,
      requestId,
      retryAfterMs,
      events: this.#readEvents(clientRequest, response, request, signal, requestId),
    };
  }

  async *#readEvents(
    clientRequest: ClientRequest,
    response: IncomingMessage,
    request: ModelRequest,
    signal: AbortSignal,
    requestId: string | null,
  ): AsyncGenerator<OpenAiResponsesRawEvent> {
    const limits = deriveOpenAiRawLimits(request.limits);
    let failure: ModelProviderError | null = null;
    let idleTimer: NodeJS.Timeout | undefined;
    const teardown = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      totalTimer.unref?.();
      clearTimeout(totalTimer);
      signal.removeEventListener("abort", onAbort);
      clientRequest.destroy();
      response.destroy();
    };
    const onAbort = (): void => {
      failure ??= abortedFailure();
      teardown();
    };
    const onIdle = (): void => {
      failure ??= timeoutFailure();
      teardown();
    };
    const resetIdle = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(onIdle, this.#timeouts.idleBodyMs);
    };

    resetIdle();
    const totalTimer = setTimeout(() => {
      failure ??= timeoutFailure();
      teardown();
    }, this.#timeouts.totalMs);
    signal.addEventListener("abort", onAbort, { once: true });
    response.on("error", () => {
      failure ??= new ModelProviderError("OpenAI transport error", { kind: "transport", retryable: true });
    });

    if (signal.aborted) {
      // The caller may abort between `stream()` resolving and the first
      // iteration, which would otherwise leave the socket open.
      teardown();
      throw abortedFailure();
    }

    try {
      const chunks = (async function* (): AsyncGenerator<Uint8Array> {
        for await (const chunk of response) {
          resetIdle();
          yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        }
      })();

      for await (const result of readSseEvents(chunks, limits)) {
        if (failure !== null) throw failure;
        switch (result.kind) {
          case "event": {
            const event = parseRawEvent(result.frame.data);
            yield event;
            break;
          }
          case "done":
            return;
          case "frame_too_large":
            throw outputFailure("raw_frame_bytes_exceeded", requestId);
          case "total_bytes_exceeded":
            throw outputFailure("raw_response_bytes_exceeded", requestId);
          case "event_limit_exceeded":
            throw outputFailure("raw_event_limit_exceeded", requestId);
          case "invalid_utf8":
            throw protocolFailure("invalid_utf8");
          case "invalid_line":
            throw protocolFailure("invalid_line");
        }
      }
      if (failure !== null) throw failure;
    } catch (error) {
      if (failure !== null) throw failure;
      if (error instanceof ModelProviderError) throw error;
      throw classifyNodeError(error as Error, signal);
    } finally {
      teardown();
    }
  }
}

function parseRawEvent(data: string): OpenAiResponsesRawEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw protocolFailure("invalid_openai_event");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw protocolFailure("invalid_openai_event");
  }
  return parsed as OpenAiResponsesRawEvent;
}

async function readBoundedBody(
  response: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  const timer = setTimeout(() => {
    response.destroy();
  }, timeoutMs);
  try {
    for await (const chunk of response) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      const remaining = maxBytes - total;
      if (remaining <= 0) break;
      const slice = buffer.subarray(0, remaining);
      chunks.push(slice);
      total += slice.length;
      if (slice.length < buffer.length) break;
    }
  } catch {
    // A destroyed body simply yields fewer bytes; the status code already
    // decides the failure class.
  } finally {
    clearTimeout(timer);
    response.destroy();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function readRequestId(response: IncomingMessage): string | null {
  for (const name of requestIdHeaders) {
    const value = sanitizeRequestId(headerValue(response, name));
    if (value !== null) return value;
  }
  return null;
}

function headerValue(response: IncomingMessage, name: string): string | null {
  const value = response.headers[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0] ?? null;
  return null;
}

function classifyNodeError(error: Error, signal: AbortSignal): ModelProviderError {
  if (signal.aborted) return abortedFailure();
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return timeoutFailure();
  return new ModelProviderError("OpenAI transport error", { kind: "transport", retryable: true });
}

function abortedFailure(): ModelProviderError {
  return new ModelProviderError("OpenAI response aborted", { kind: "aborted" });
}

function timeoutFailure(): ModelProviderError {
  return new ModelProviderError("OpenAI response timed out", { kind: "timeout", requestId: null });
}

function outputFailure(code: string, requestId: string | null): ModelProviderError {
  return new ModelProviderError("OpenAI response exceeded a stream limit", {
    kind: "output_validation",
    code,
    requestId,
  });
}

function protocolFailure(code: string): ModelProviderError {
  return new ModelProviderError("OpenAI transport rejected the request", {
    kind: "protocol",
    code,
    requestId: null,
  });
}
