import { describe, expect, it } from "vitest";

import {
  isRetryableOpenAiStatus,
  openAiHttpFailure,
  openAiMaxRetryAfterMs,
  parseOpenAiErrorEnvelope,
  readRetryAfterMs,
  sanitizeProviderCode,
  sanitizeRequestId,
} from "../../../src/adapters/model/openai-responses-error.js";

describe("isRetryableOpenAiStatus", () => {
  it("retries timeouts, conflicts, rate limits and server failures", () => {
    for (const status of [408, 409, 429, 500, 502, 503, 504, 529]) {
      expect(isRetryableOpenAiStatus(status), String(status)).toBe(true);
    }
  });

  it("never retries redirects or client errors", () => {
    for (const status of [301, 302, 307, 400, 401, 403, 404, 413, 422]) {
      expect(isRetryableOpenAiStatus(status), String(status)).toBe(false);
    }
  });
});

describe("openAiHttpFailure", () => {
  it("omits hints the wire did not provide", () => {
    expect(
      openAiHttpFailure({ status: 401, requestId: "req-1", providerCode: null, retryAfterMs: null }),
    ).toEqual({ kind: "http", status: 401, retryable: false, requestId: "req-1" });
  });

  it("carries the provider code and retry delay", () => {
    expect(
      openAiHttpFailure({
        status: 429,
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
});

describe("parseOpenAiErrorEnvelope", () => {
  it("reads the error code and type", () => {
    expect(parseOpenAiErrorEnvelope('{"error":{"code":"invalid_api_key","type":"auth"}}')).toEqual({
      code: "invalid_api_key",
      type: "auth",
    });
  });

  it("falls back to a top-level code", () => {
    expect(parseOpenAiErrorEnvelope('{"code":"server_error"}')).toEqual({
      code: "server_error",
      type: null,
    });
  });

  it("never surfaces the provider message", () => {
    const envelope = parseOpenAiErrorEnvelope(
      '{"error":{"message":"echoed prompt text","code":"bad","param":"input"}}',
    );

    expect(JSON.stringify(envelope)).not.toContain("echoed prompt text");
    expect(envelope).toEqual({ code: "bad", type: null });
  });

  it("returns empty hints for unparsable bodies", () => {
    expect(parseOpenAiErrorEnvelope("<html>gateway</html>")).toEqual({ code: null, type: null });
    expect(parseOpenAiErrorEnvelope("null")).toEqual({ code: null, type: null });
  });
});

describe("stable metadata sanitizers", () => {
  it("keeps only allowlisted characters", () => {
    expect(sanitizeProviderCode("context_length_exceeded")).toBe("context_length_exceeded");
    expect(sanitizeProviderCode("bad code")).toBeNull();
    expect(sanitizeProviderCode('"quoted"')).toBeNull();
    expect(sanitizeProviderCode("")).toBeNull();
    expect(sanitizeProviderCode(undefined)).toBeNull();
  });

  it("rejects metadata longer than the neutral event limit", () => {
    expect(sanitizeRequestId("a".repeat(128))).toBe("a".repeat(128));
    expect(sanitizeRequestId("a".repeat(129))).toBeNull();
  });

  it("drops control characters from request ids", () => {
    expect(sanitizeRequestId("req_abc:1-2")).toBe("req_abc:1-2");
    expect(sanitizeRequestId("req\nabc")).toBeNull();
  });
});

describe("readRetryAfterMs", () => {
  const now = Date.parse("2026-11-03T00:00:00.000Z");

  it("reads delta-seconds", () => {
    expect(readRetryAfterMs("2", now)).toBe(2_000);
    expect(readRetryAfterMs(" 0 ", now)).toBe(0);
  });

  it("reads an HTTP date", () => {
    expect(readRetryAfterMs("Tue, 03 Nov 2026 00:00:05 GMT", now)).toBe(5_000);
    expect(readRetryAfterMs("Tue, 03 Nov 2026 00:00:00 GMT", now)).toBe(0);
  });

  it("clamps hostile values", () => {
    expect(readRetryAfterMs("99999999", now)).toBe(openAiMaxRetryAfterMs);
    expect(readRetryAfterMs("Tue, 03 Nov 2026 00:00:00 GMT", now + 10_000)).toBe(0);
  });

  it("ignores garbage", () => {
    expect(readRetryAfterMs(null, now)).toBeNull();
    expect(readRetryAfterMs("soon", now)).toBeNull();
    expect(readRetryAfterMs("", now)).toBeNull();
    expect(readRetryAfterMs("-5", now)).toBeNull();
  });
});
