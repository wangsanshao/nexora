import { validateHeaderValue } from "node:http";

import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "openai";

import { deepFreeze } from "../../domain/json-value.js";
import { CredentialProviderError, type CredentialProvider, type CredentialRef } from "../../ports/credential-provider.js";
import { ModelProviderError, type ModelRequest } from "../../ports/model-provider.js";
import { SafeCredentialProvider } from "../credentials/safe-credential-provider.js";
import {
  openAiHttpFailure,
  readRetryAfterMs,
  sanitizeProviderCode,
  sanitizeRequestId,
} from "./openai-responses-error.js";
import type {
  OpenAiResponsesRawEvent,
  OpenAiResponsesStreamClient,
  OpenAiResponsesStreamResponse,
} from "./openai-responses-model-provider.js";
import { deriveOpenAiRawLimits } from "./openai-responses-raw-limits.js";
import { buildOpenAiResponsesBody } from "./openai-responses-request.js";

export interface OpenAiResponsesTimeouts {
  /**
   * Deadline for the whole request, including the body read. The SDK enforces
   * it through the same abort signal the caller passes in.
   */
  readonly totalMs: number;
  /** Maximum silence between two events before the stream is declared dead. */
  readonly idleBodyMs: number;
}

export const defaultOpenAiResponsesTimeouts: OpenAiResponsesTimeouts = deepFreeze({
  totalMs: 600_000,
  idleBodyMs: 120_000,
});

interface OpenAiResponsesSdkClientBaseOptions {
  /** Base URL such as `https://api.openai.com/v1`; must be http(s) with no query. */
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeouts?: Partial<OpenAiResponsesTimeouts>;
  readonly maxRequestBodyBytes?: number;
  readonly userAgent?: string;
  readonly now?: () => number;
  /** Append the Responses API server-side `web_search` tool to every request. */
  readonly hostedWebSearch?: boolean;
}

export type OpenAiResponsesSdkClientOptions = OpenAiResponsesSdkClientBaseOptions & (
  | {
      /** Resolved per request so credentials can rotate without a rebuild. */
      readonly apiKey: string | (() => string | Promise<string>);
      readonly credentialProvider?: never;
      readonly credentialRef?: never;
    }
  | {
      readonly apiKey?: never;
      readonly credentialProvider: CredentialProvider;
      readonly credentialRef?: CredentialRef;
    }
);

const defaultMaxRequestBodyBytes = 4 * 1024 * 1024;
const requestIdHeaders = ["x-request-id", "openai-request-id", "request-id"] as const;
const forbiddenHeaderNames = new Set(["authorization", "host", "content-length"]);

/**
 * OpenAI Responses transport built on the official SDK (ADR-0045).
 *
 * The SDK owns HTTP, SSE parsing, framing and basic error classification; this
 * adapter keeps what the product promises: no redirects, no ambient
 * credentials, one credential lookup per request, a bounded request body, a
 * bounded event stream, sanitized request metadata and `maxRetries: 0` so the
 * Turn layer stays the only place that decides to retry.
 */
export class OpenAiResponsesSdkClient implements OpenAiResponsesStreamClient {
  readonly #baseUrl: string;
  readonly #credentials: CredentialProvider;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #timeouts: OpenAiResponsesTimeouts;
  readonly #maxRequestBodyBytes: number;
  readonly #userAgent: string;
  readonly #now: () => number;
  readonly #hostedWebSearch: boolean;

  constructor(options: OpenAiResponsesSdkClientOptions) {
    const base = parseBaseUrl(options.baseUrl);
    const extraHeaders = options.headers ?? {};
    for (const name of Object.keys(extraHeaders)) {
      if (forbiddenHeaderNames.has(name.toLowerCase())) {
        throw protocolFailure("invalid_transport_option");
      }
    }
    const { apiKey, credentialProvider } = options;
    const credentialRef = options.credentialRef ?? "openai";
    if ((apiKey === undefined) === (credentialProvider === undefined)
      || (apiKey !== undefined && typeof apiKey !== "string" && typeof apiKey !== "function")
      || (credentialProvider !== undefined && (credentialProvider === null || typeof credentialProvider.resolve !== "function" || typeof credentialProvider.status !== "function"))
      || (options.credentialRef !== undefined && credentialProvider === undefined)
      || credentialRef !== "openai") {
      throw protocolFailure("invalid_transport_option");
    }
    this.#baseUrl = base;
    // The wrapper independently bounds custom providers that ignore cancellation.
    this.#credentials = new SafeCredentialProvider({
      env: {},
      injected: credentialProvider !== undefined ? (signal) => credentialProvider.resolve(credentialRef, signal) : apiKey!,
    });
    this.#headers = extraHeaders;
    this.#timeouts = { ...defaultOpenAiResponsesTimeouts, ...options.timeouts };
    this.#maxRequestBodyBytes = options.maxRequestBodyBytes ?? defaultMaxRequestBodyBytes;
    this.#userAgent = options.userAgent ?? "nexora";
    this.#now = options.now ?? Date.now;
    this.#hostedWebSearch = options.hostedWebSearch === true;
  }

  async stream(request: ModelRequest, signal: AbortSignal): Promise<OpenAiResponsesStreamResponse> {
    if (signal.aborted) throw abortedFailure();
    const payload = buildOpenAiResponsesBody(request, { hostedWebSearch: this.#hostedWebSearch });
    assertRequestBodyFits(payload, this.#maxRequestBodyBytes);
    const apiKey = await this.#resolveApiKey(signal);
    if (signal.aborted) throw abortedFailure();

    const client = new OpenAI({
      apiKey,
      baseURL: this.#baseUrl,
      // Retrying is the Turn layer's decision; the SDK must not add its own.
      maxRetries: 0,
      timeout: this.#timeouts.totalMs,
      // No redirects, no ambient credentials: the SDK is handed a constrained fetch.
      fetch: constrainedFetch,
      defaultHeaders: {
        ...this.#headers,
        accept: "text/event-stream",
        "user-agent": this.#userAgent,
      },
    });

    try {
      const { data, response } = await client.responses
        .create(payload as unknown as OpenAI.Responses.ResponseCreateParamsStreaming, { signal })
        .withResponse();
      const contentType = response.headers.get("content-type");
      if (contentType === null || !contentType.toLowerCase().startsWith("text/event-stream")) {
        throw protocolFailure("unexpected_content_type");
      }
      const requestId = readRequestId(response.headers);
      return {
        status: response.status,
        requestId,
        retryAfterMs: readRetryAfterMs(response.headers.get("retry-after"), this.#now()),
        events: this.#readEvents(data as AsyncIterable<unknown>, request, signal, requestId),
      };
    } catch (error) {
      // Our own failures (content type, credentials) must keep their class.
      if (error instanceof ModelProviderError) throw error;
      throw classifySdkError(error, signal, this.#now);
    }
  }

  async #resolveApiKey(signal: AbortSignal): Promise<string> {
    try {
      const value = await this.#credentials.resolve("openai", signal);
      if (signal.aborted) throw abortedFailure();
      try {
        validateHeaderValue("authorization", `Bearer ${value}`);
      } catch {
        throw new CredentialProviderError("invalid");
      }
      return value;
    } catch (error) {
      if (signal.aborted || (error instanceof CredentialProviderError && error.code === "aborted")) throw abortedFailure();
      const code = error instanceof CredentialProviderError ? error.code : "candidate_failure";
      throw protocolFailure(`credential_${code}`);
    }
  }

  async *#readEvents(
    events: AsyncIterable<unknown>,
    request: ModelRequest,
    signal: AbortSignal,
    requestId: string | null,
  ): AsyncGenerator<OpenAiResponsesRawEvent> {
    const limits = deriveOpenAiRawLimits(request.limits);
    let count = 0;
    let bytes = 0;
    let failure: ModelProviderError | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      failure ??= abortedFailure();
    };
    const clearIdle = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    const resetIdle = (): void => {
      clearIdle();
      idleTimer = setTimeout(() => {
        failure ??= timeoutFailure();
      }, this.#timeouts.idleBodyMs);
      idleTimer.unref?.();
    };

    resetIdle();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      clearIdle();
      signal.removeEventListener("abort", onAbort);
      throw abortedFailure();
    }

    try {
      for await (const event of events) {
        if (failure !== null) throw failure;
        resetIdle();
        count += 1;
        if (count > limits.maxEvents) throw outputFailure("raw_event_limit_exceeded", requestId);
        const size = Buffer.byteLength(JSON.stringify(event) ?? "null", "utf8");
        if (size > limits.maxEventBytes) throw outputFailure("raw_event_bytes_exceeded", requestId);
        bytes += size;
        if (bytes > limits.maxTotalBytes) throw outputFailure("raw_response_bytes_exceeded", requestId);
        yield asRawEvent(event);
      }
      if (failure !== null) throw failure;
    } catch (error) {
      if (failure !== null) throw failure;
      if (error instanceof ModelProviderError) throw error;
      throw classifySdkError(error, signal, this.#now);
    } finally {
      clearIdle();
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * The SDK is handed a fetch that never follows a redirect and never sends
 * ambient cookies. `manual` (not `error`) keeps the 3xx response visible so it
 * maps to a non-retryable HTTP failure instead of a retryable transport error.
 */
const constrainedFetch: typeof fetch = async (input, init) =>
  fetch(input, { ...init, redirect: "manual", credentials: "omit" });

function parseBaseUrl(value: string): string {
  let base: URL;
  try {
    base = new URL(value);
  } catch {
    throw protocolFailure("invalid_base_url");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") throw protocolFailure("invalid_base_url");
  if (base.username.length > 0 || base.password.length > 0 || base.search.length > 0 || base.hash.length > 0) {
    throw protocolFailure("invalid_base_url");
  }
  return value.replace(/\/+$/, "");
}

function readRequestId(headers: Headers): string | null {
  for (const name of requestIdHeaders) {
    const value = sanitizeRequestId(headers.get(name));
    if (value !== null) return value;
  }
  return null;
}

function asRawEvent(event: unknown): OpenAiResponsesRawEvent {
  if (typeof event !== "object" || event === null || Array.isArray(event)) {
    throw protocolFailure("invalid_openai_event");
  }
  return event as OpenAiResponsesRawEvent;
}

function classifySdkError(error: unknown, signal: AbortSignal, now: () => number): ModelProviderError {
  if (signal.aborted || error instanceof APIUserAbortError) return abortedFailure();
  if (error instanceof APIConnectionTimeoutError) return timeoutFailure();
  if (error instanceof APIConnectionError) {
    return new ModelProviderError("OpenAI transport error", { kind: "transport", retryable: true });
  }
  if (error instanceof APIError) {
    if (error.status === undefined) {
      return new ModelProviderError("OpenAI transport error", { kind: "transport", retryable: true });
    }
    return new ModelProviderError(
      "OpenAI HTTP error",
      openAiHttpFailure({
        status: error.status,
        requestId: sanitizeRequestId(error.requestID ?? error.headers?.get("x-request-id") ?? null),
        providerCode: sanitizeProviderCode(error.code) ?? sanitizeProviderCode(error.type),
        retryAfterMs: readRetryAfterMs(error.headers?.get("retry-after"), now()),
      }),
    );
  }
  return new ModelProviderError("OpenAI transport error", { kind: "transport", retryable: true });
}

function assertRequestBodyFits(value: unknown, maxBytes: number): void {
  let bytes = 0;
  let nodes = 0;
  const consume = (count: number): void => {
    if (count > maxBytes - bytes) throw protocolFailure("request_body_too_large");
    bytes += count;
  };
  const string = (value: string): void => {
    consume(2);
    // Every UTF-16 code unit costs at least one serialized byte.
    if (value.length > maxBytes - bytes) throw protocolFailure("request_body_too_large");
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) consume(2);
      else if (code < 32) consume(6);
      else if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { consume(4); index += 1; }
        else consume(6);
      } else if (code >= 0xdc00 && code <= 0xdfff) consume(6);
      else consume(code < 128 ? 1 : code < 2048 ? 2 : 3);
    }
  };
  const visit = (value: unknown, depth: number): void => {
    nodes += 1;
    if (nodes > 2_000_000 || depth > 128) throw protocolFailure("request_body_too_large");
    if (value === null) consume(4);
    else if (typeof value === "string") string(value);
    else if (typeof value === "boolean") consume(value ? 4 : 5);
    else if (typeof value === "number" && Number.isFinite(value)) consume(String(value).length);
    else if (Array.isArray(value)) {
      consume(2 + Math.max(0, value.length - 1));
      for (const child of value) visit(child, depth + 1);
    } else if (typeof value === "object" && value !== null) {
      consume(2);
      let count = 0;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (count++ > 0) consume(1);
        string(key);
        consume(1);
        visit((value as Record<string, unknown>)[key], depth + 1);
      }
    } else throw protocolFailure("invalid_request_body");
  };
  visit(value, 0);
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
