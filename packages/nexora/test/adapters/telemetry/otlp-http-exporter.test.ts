import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { createOtlpExporter } from "../../../src/adapters/telemetry/otlp-http-exporter.js";

interface Captured {
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function collector(status = 200, response?: Record<string, unknown>): Promise<{ url: string; requests: Captured[] }> {
  const requests: Captured[] = [];
  const server = createServer((request: IncomingMessage, result: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({ url: request.url ?? "", headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
      result.writeHead(status, { "content-type": "application/json" });
      result.end(JSON.stringify(response ?? {}));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

function span(overrides: Partial<Parameters<ReturnType<typeof createOtlpExporter>["recordSpan"]>[0]> = {}) {
  return {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    parentSpanId: null,
    name: "nexora.turn",
    startUnixNano: "1000000000",
    endUnixNano: "2000000000",
    status: "ok" as const,
    attributes: { provider: "scripted" },
    ...overrides,
  };
}

describe("otlp http exporter", () => {
  it("posts traces then metrics with a service resource", async () => {
    const target = await collector();
    const exporter = createOtlpExporter({ endpoint: target.url, serviceName: "nexora", version: "1.0.0", now: () => 1_000 });

    exporter.recordSpan(span());
    exporter.recordMetric("nexora.turn.duration", "histogram", "ms", 42, { status: "completed" });
    await exporter.flush();

    expect(target.requests.map((request) => request.url)).toEqual(["/v1/traces", "/v1/metrics"]);
    expect(target.requests[0]!.headers["content-type"]).toBe("application/json");
    const traces = JSON.parse(target.requests[0]!.body) as { resourceSpans: Array<{ resource: { attributes: unknown[] }; scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }> };
    expect(JSON.stringify(traces.resourceSpans[0]!.resource.attributes)).toContain("service.name");
    expect(traces.resourceSpans[0]!.scopeSpans[0]!.spans[0]).toMatchObject({ name: "nexora.turn", status: { code: 1 } });
    const metrics = JSON.parse(target.requests[1]!.body) as { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<{ name: string }> }> }> };
    expect(metrics.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.name).toBe("nexora.turn.duration");
    expect(exporter.diagnostics()).toMatchObject({ enabled: true, spans: 0, series: 0, exports: 2, failures: 0 });
  });

  it("preserves a base path on the endpoint", async () => {
    const target = await collector();
    const exporter = createOtlpExporter({ endpoint: `${target.url}/otlp` });
    exporter.recordSpan(span());
    await exporter.flush();
    expect(target.requests[0]!.url).toBe("/otlp/v1/traces");
  });

  it("never sends identifiers or content", async () => {
    const target = await collector();
    const exporter = createOtlpExporter({ endpoint: target.url });
    exporter.recordSpan(span({ attributes: { provider: "openai", threadId: "thread-1", turnId: "turn-1", prompt: "secret" } }));
    exporter.recordMetric("nexora.model.retries", "sum", "1", 1, { provider: "openai", callId: "call-1" });
    await exporter.flush();

    const payload = target.requests.map((request) => request.body).join("\n");
    expect(payload).not.toContain("thread-1");
    expect(payload).not.toContain("turn-1");
    expect(payload).not.toContain("call-1");
    expect(payload).not.toContain("secret");
  });

  it("bounds buffered spans and series", async () => {
    const target = await collector();
    const exporter = createOtlpExporter({ endpoint: target.url, maxSpans: 2, maxSeries: 1 });
    for (let index = 0; index < 5; index += 1) exporter.recordSpan(span({ spanId: index.toString(16).padStart(16, "0") }));
    exporter.recordMetric("nexora.model.retries", "sum", "1", 1, { provider: "a" });
    exporter.recordMetric("nexora.model.retries", "sum", "1", 1, { provider: "b" });

    expect(exporter.diagnostics()).toMatchObject({ spans: 2, series: 1, droppedSpans: 3, droppedSeries: 1 });
    await exporter.flush();
    expect(exporter.diagnostics()).toMatchObject({ spans: 0, series: 0 });
  });

  it("counts a rejected export without throwing", async () => {
    const target = await collector(500);
    const exporter = createOtlpExporter({ endpoint: target.url });
    exporter.recordSpan(span());
    await expect(exporter.flush()).resolves.toBeUndefined();
    expect(exporter.diagnostics().failures).toBeGreaterThan(0);
  });

  it("disables itself for an invalid endpoint", async () => {
    for (const endpoint of ["not a url", "ftp://127.0.0.1:1", "http://user:pass@127.0.0.1:1"]) {
      const exporter = createOtlpExporter({ endpoint });
      expect(exporter.diagnostics()).toMatchObject({ enabled: false, code: "otel_endpoint_invalid" });
      expect(() => exporter.recordSpan(span())).not.toThrow();
      await expect(exporter.flush()).resolves.toBeUndefined();
    }
  });

  it("resolves when the collector is unreachable", async () => {
    const target = await collector();
    const closed = target.url;
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));

    const exporter = createOtlpExporter({ endpoint: closed, timeoutMs: 200 });
    exporter.recordSpan(span());
    const started = Date.now();
    await expect(exporter.flush()).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(exporter.diagnostics().failures).toBeGreaterThan(0);
  });
});
