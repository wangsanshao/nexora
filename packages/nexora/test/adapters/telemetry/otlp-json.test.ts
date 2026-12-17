import { describe, expect, it } from "vitest";

import { buildMetricsPayload, buildTracePayload, encodeAttributes, filterAttributes } from "../../../src/adapters/telemetry/otlp-json.js";

const identity = { serviceName: "nexora", version: "1.2.3" };

describe("otlp json encoding", () => {
  it("keeps only allowlisted attributes, drops null and bounds strings", () => {
    const filtered = filterAttributes({
      provider: "openai",
      model: "m".repeat(300),
      threadId: "thread-1",
      turnId: "turn-1",
      prompt: "secret",
      code: null,
      status: "ok",
    });

    expect(filtered["provider"]).toBe("openai");
    expect(String(filtered["model"]).length).toBe(257);
    expect(filtered["status"]).toBe("ok");
    expect(filtered).not.toHaveProperty("threadId");
    expect(filtered).not.toHaveProperty("turnId");
    expect(filtered).not.toHaveProperty("prompt");
    expect(filtered).not.toHaveProperty("code");
  });

  it("caps the number of attributes", () => {
    const allowed = ["provider", "model", "mode", "status", "code", "kind", "reason", "retryable", "attempt", "delayMs",
      "retries", "stepOrdinal", "toolName", "toolCount", "count", "droppedCount", "records", "bytes", "truncated", "durationMs"];
    const attributes = Object.fromEntries(allowed.map((key) => [key, key === "bytes" ? 1 : "x"]));
    expect(Object.keys(filterAttributes(attributes))).toHaveLength(16);
  });

  it("never exports credentials: token, authorization and secret keys are dropped even if a caller passes them", () => {
    const accessToken = "access-secret-abc123";
    const refreshToken = "refresh-secret-xyz789";
    const filtered = filterAttributes({
      provider: "openai",
      access_token: accessToken,
      refresh_token: refreshToken,
      authorization: `Bearer ${accessToken}`,
      token: accessToken,
      "x-api-key": "sk-secret",
    });
    expect(filtered).toEqual({ provider: "openai" });
    // A whole payload built from spans carrying credentials does not leak them.
    const payload = buildTracePayload([{
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      parentSpanId: null,
      name: "nexora.turn",
      startUnixNano: "1",
      endUnixNano: "2",
      status: "ok",
      attributes: { access_token: accessToken, refresh_token: refreshToken, provider: "openai" },
    }], identity);
    const encoded = JSON.stringify(payload);
    expect(encoded).not.toContain(accessToken);
    expect(encoded).not.toContain(refreshToken);
  });

  it("encodes attribute values by OTLP type", () => {
    expect(encodeAttributes({ provider: "openai", count: 3, ratio: 0.5, ok: true })).toEqual([
      { key: "provider", value: { stringValue: "openai" } },
      { key: "count", value: { intValue: "3" } },
      { key: "ratio", value: { doubleValue: 0.5 } },
      { key: "ok", value: { boolValue: true } },
    ]);
  });

  it("builds a resource-scoped trace payload", () => {
    const payload = buildTracePayload([{
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      parentSpanId: null,
      name: "nexora.turn",
      startUnixNano: "1000000000",
      endUnixNano: "2000000000",
      status: "error",
      attributes: { provider: "scripted", threadId: "thread-1" },
    }], identity) as {
      resourceSpans: Array<{ resource: { attributes: unknown[] }; scopeSpans: Array<{ scope: { name: string }; spans: Array<Record<string, unknown>> }> }>;
    };

    const resourceSpan = payload.resourceSpans[0]!;
    expect(resourceSpan.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "nexora" } },
      { key: "service.version", value: { stringValue: "1.2.3" } },
    ]);
    expect(resourceSpan.scopeSpans[0]!.scope).toEqual({ name: "nexora", version: "1.2.3" });
    const span = resourceSpan.scopeSpans[0]!.spans[0]!;
    expect(span).toMatchObject({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      name: "nexora.turn",
      kind: 1,
      startTimeUnixNano: "1000000000",
      endTimeUnixNano: "2000000000",
      status: { code: 2 },
    });
    expect(span).not.toHaveProperty("parentSpanId");
    expect(span["attributes"]).toEqual([{ key: "provider", value: { stringValue: "scripted" } }]);
  });

  it("keeps a parent span id for child spans", () => {
    const payload = buildTracePayload([{
      traceId: "a".repeat(32),
      spanId: "c".repeat(16),
      parentSpanId: "b".repeat(16),
      name: "nexora.model.request",
      startUnixNano: "1",
      endUnixNano: "2",
      status: "ok",
      attributes: {},
    }], identity) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }> };

    expect(payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]).toMatchObject({
      parentSpanId: "b".repeat(16),
      status: { code: 1 },
    });
  });

  it("aggregates sums and histograms", () => {
    const payload = buildMetricsPayload([
      { name: "nexora.model.retries", unit: "1", kind: "sum", attributes: { provider: "openai" }, values: [1, 1, 1] },
      { name: "nexora.turn.duration", unit: "ms", kind: "histogram", attributes: {}, values: [5, 150, 20_000] },
    ], identity, "1000000000", "2000000000") as {
      resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<Record<string, unknown>> }> }>;
    };

    const metrics = payload.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    expect(metrics[0]).toMatchObject({
      name: "nexora.model.retries",
      unit: "1",
      sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ asInt: "3" }] },
    });
    const histogram = metrics[1]!["histogram"] as { dataPoints: Array<Record<string, unknown>> };
    expect(histogram.dataPoints[0]).toMatchObject({ count: 3, sum: 20_155 });
    expect((histogram.dataPoints[0]!["bucketCounts"] as string[]).reduce((total, count) => total + Number(count), 0)).toBe(3);
    expect((histogram.dataPoints[0]!["explicitBounds"] as number[]).length).toBe(10);
  });
});
