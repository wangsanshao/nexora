import { describe, expect, it } from "vitest";

import { domainFailureFromProviderError } from "../../../src/application/agent/agent-turn-runner.js";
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
    ).toEqual({ code: "model_http", message: "provider failed" });
  });
});
