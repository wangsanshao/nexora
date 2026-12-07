import { describe, expect, it } from "vitest";

import { domainFailureFromProviderError } from "../../../src/application/agent/agent-turn-runner.js";
import { parseFailure } from "../../../src/application/agent/model-stream-event-parser.js";
import {
  ModelProviderError,
  classifyModelProviderFailure,
  type ModelProviderFailure,
} from "../../../src/ports/model-provider.js";

function errorWith(failure: ModelProviderFailure): ModelProviderError {
  return new ModelProviderError("provider failed", failure);
}

describe("classifyModelProviderFailure", () => {
  it("recognizes context-window rejections", () => {
    expect(classifyModelProviderFailure({ kind: "http", status: 413, retryable: false, requestId: "r1" })).toBe("context_limit");
    expect(
      classifyModelProviderFailure({
        kind: "http",
        status: 400,
        retryable: false,
        requestId: "r1",
        providerCode: "context_length_exceeded",
      }),
    ).toBe("context_limit");
    expect(
      classifyModelProviderFailure({ kind: "stream_failed", providerCode: "maximum_context_length", requestId: null }),
    ).toBe("context_limit");
    expect(classifyModelProviderFailure({ kind: "protocol", code: "context_window_exceeded", requestId: null })).toBe("context_limit");
    expect(classifyModelProviderFailure({ kind: "incomplete", reason: "too many tokens", requestId: null })).toBe("context_limit");
  });

  it("leaves unrelated failures alone", () => {
    expect(classifyModelProviderFailure({ kind: "aborted" })).toBe("other");
    expect(classifyModelProviderFailure({ kind: "timeout", requestId: null })).toBe("other");
    expect(classifyModelProviderFailure({ kind: "http", status: 429, retryable: true, requestId: null })).toBe("other");
    expect(classifyModelProviderFailure({ kind: "stream_failed", providerCode: "rate_limit_exceeded", requestId: null })).toBe("other");
    expect(classifyModelProviderFailure({ kind: "transport", retryable: true })).toBe("other");
  });
});

describe("parseFailure", () => {
  it("keeps optional HTTP hints", () => {
    expect(
      parseFailure({
        kind: "http",
        status: 429,
        retryable: true,
        requestId: "req-1",
        providerCode: "rate_limit_exceeded",
        retryAfterMs: 2_000,
      }),
    ).toEqual({
      kind: "http",
      status: 429,
      retryable: true,
      requestId: "req-1",
      providerCode: "rate_limit_exceeded",
      retryAfterMs: 2_000,
    });
  });

  it("accepts an HTTP failure without hints", () => {
    expect(parseFailure({ kind: "http", status: 500, retryable: true, requestId: null })).toEqual({
      kind: "http",
      status: 500,
      retryable: true,
      requestId: null,
    });
  });

  it("rejects unknown keys and invalid hints", () => {
    expect(() =>
      parseFailure({
        kind: "http",
        status: 500,
        retryable: true,
        requestId: null,
        attempt: 2,
      }),
    ).toThrow();
    expect(() =>
      parseFailure({
        kind: "http",
        status: 500,
        retryable: true,
        requestId: null,
        retryAfterMs: -1,
      }),
    ).toThrow();
    expect(() =>
      parseFailure({
        kind: "http",
        status: 500,
        retryable: true,
        requestId: null,
        providerCode: "bad code",
      }),
    ).toThrow();
  });
});

describe("domainFailureFromProviderError", () => {
  it("maps context-limit failures to the stable domain code", () => {
    expect(
      domainFailureFromProviderError(
        errorWith({ kind: "stream_failed", providerCode: "context_length_exceeded", requestId: null }),
      ),
    ).toEqual({
      code: "context_window_exceeded",
      message: "Model provider rejected the request as exceeding its context window",
    });
  });

  it("keeps the existing kind-based code for other failures", () => {
    expect(
      domainFailureFromProviderError(errorWith({ kind: "http", status: 500, retryable: true, requestId: "r1" })),
    ).toEqual({ code: "model_http", message: "provider failed (HTTP 500)" });
  });

  it("appends status and providerCode for http failures", () => {
    expect(
      domainFailureFromProviderError(
        errorWith({ kind: "http", status: 403, retryable: false, requestId: "r1", providerCode: "model_not_allowed" }),
      ),
    ).toEqual({ code: "model_http", message: "provider failed (HTTP 403 model_not_allowed)" });
  });

  it("appends only the status for http failures without a providerCode", () => {
    expect(
      domainFailureFromProviderError(errorWith({ kind: "http", status: 500, retryable: true, requestId: "r1" })),
    ).toEqual({ code: "model_http", message: "provider failed (HTTP 500)" });
  });

  it("appends the providerCode for stream_failed failures", () => {
    expect(
      domainFailureFromProviderError(errorWith({ kind: "stream_failed", providerCode: "rate_limit_exceeded", requestId: null })),
    ).toEqual({ code: "model_stream_failed", message: "provider failed (rate_limit_exceeded)" });
  });

  it("keeps the original message for failures without provider details", () => {
    expect(
      domainFailureFromProviderError(errorWith({ kind: "timeout", requestId: null })),
    ).toEqual({ code: "model_timeout", message: "provider failed" });
    expect(
      domainFailureFromProviderError(errorWith({ kind: "stream_failed", providerCode: null, requestId: null })),
    ).toEqual({ code: "model_stream_failed", message: "provider failed" });
  });
});
