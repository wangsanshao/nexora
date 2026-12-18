import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

import type { AttributeValue, ExporterDiagnostics, FinishedSpan, MetricSeries, TelemetryExporter } from "../../ports/telemetry-exporter.js";
import { buildMetricsPayload, buildTracePayload, filterAttributes, type ResourceIdentity } from "./otlp-json.js";

export interface OtlpExporterOptions {
  /** Base URL; `/v1/traces` and `/v1/metrics` are appended. */
  readonly endpoint: string;
  readonly serviceName?: string;
  readonly version?: string;
  readonly timeoutMs?: number;
  readonly maxSpans?: number;
  readonly maxSeries?: number;
  readonly maxValuesPerSeries?: number;
  readonly maxRequestBytes?: number;
  readonly now?: () => number;
}

export const defaultOtlpTimeoutMs = 2_000;
export const defaultMaxSpans = 512;
export const defaultMaxSeries = 128;
const defaultMaxValuesPerSeries = 1_024;
const defaultMaxRequestBytes = 524_288;
const spansPerRequest = 128;
const seriesPerRequest = 64;

interface SeriesState {
  readonly name: string;
  readonly kind: "sum" | "histogram";
  readonly unit: string;
  readonly attributes: Readonly<Record<string, AttributeValue>>;
  readonly values: number[];
}

/**
 * Bounded OTLP/HTTP JSON exporter.
 *
 * Everything is best effort: an invalid endpoint disables export, a failing
 * request only increments a counter, and nothing here throws, retries or keeps
 * the process alive on its own.
 */
export function createOtlpExporter(options: OtlpExporterOptions): TelemetryExporter {
  let target: { readonly base: string; readonly secure: boolean } | null;
  try {
    const url = new URL(options.endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("unsupported protocol");
    if (url.username !== "" || url.password !== "") throw new Error("credentials in endpoint");
    if (url.protocol === "https:" && url.hostname.length === 0) throw new Error("missing host");
    const base = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
    target = { base, secure: url.protocol === "https:" };
  } catch {
    target = null;
  }
  if (target === null) {
    return disabled("otel_endpoint_invalid");
  }
  const endpoint = target;
  const identity: ResourceIdentity = { serviceName: options.serviceName ?? "nexora", version: options.version ?? "0.0.0" };
  const timeoutMs = options.timeoutMs ?? defaultOtlpTimeoutMs;
  const maxSpans = options.maxSpans ?? defaultMaxSpans;
  const maxSeries = options.maxSeries ?? defaultMaxSeries;
  const maxValuesPerSeries = options.maxValuesPerSeries ?? defaultMaxValuesPerSeries;
  const maxRequestBytes = options.maxRequestBytes ?? defaultMaxRequestBytes;
  const now = options.now ?? (() => Date.now());

  let spans: FinishedSpan[] = [];
  const series = new Map<string, SeriesState>();
  let droppedSpans = 0;
  let droppedSeries = 0;
  let exports = 0;
  let failures = 0;
  let pending: Promise<void> | null = null;
  const startedAt = nano(now());

  const post = async (path: string, body: string): Promise<void> => {
    const url = new URL(`${endpoint.base}${path}`);
    const request = endpoint.secure ? httpsRequest : httpRequest;
    await new Promise<void>((resolve) => {
      let settled = false;
      let client: ReturnType<typeof request> | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      // The socket `timeout` only fires once a connection is established, so a
      // stalled connect (e.g. a just-closed port whose SYN is silently dropped
      // on Windows) would otherwise wait on the OS-level retry. This hard
      // deadline bounds the whole request, connection included.
      const timer = setTimeout(() => { failures += 1; client?.destroy(); finish(); }, timeoutMs);
      try {
        const httpClient = request({
          method: "POST",
          hostname: url.hostname,
          port: url.port.length > 0 ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
          path: `${url.pathname}${url.search}`,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body, "utf8"),
          },
          timeout: timeoutMs,
          agent: false,
        }, (response) => {
          response.resume();
          if ((response.statusCode ?? 0) >= 300) failures += 1;
          finish();
        });
        client = httpClient;
        // Telemetry must never keep the process alive on its own.
        httpClient.on("socket", (socket) => socket.unref());
        httpClient.on("timeout", () => { failures += 1; httpClient.destroy(); finish(); });
        httpClient.on("error", () => { failures += 1; finish(); });
        httpClient.end(body);
      } catch {
        failures += 1;
        finish();
      }
    });
  };

  const send = async (): Promise<void> => {
    const spanBatch = spans.splice(0, spans.length);
    const seriesBatch = [...series.values()];
    series.clear();
    if (spanBatch.length > 0) {
      for (let index = 0; index < spanBatch.length; index += spansPerRequest) {
        const chunk = spanBatch.slice(index, index + spansPerRequest);
        const body = JSON.stringify(buildTracePayload(chunk, identity));
        if (Buffer.byteLength(body, "utf8") > maxRequestBytes) {
          failures += 1;
          continue;
        }
        await post("/v1/traces", body);
        exports += 1;
      }
    }
    const metrics: MetricSeries[] = seriesBatch.map((entry) => ({
      name: entry.name,
      unit: entry.unit,
      kind: entry.kind,
      attributes: filterAttributes(entry.attributes),
      values: entry.values,
    }));
    const time = nano(now());
    for (let index = 0; index < metrics.length; index += seriesPerRequest) {
      const chunk = metrics.slice(index, index + seriesPerRequest);
      const body = JSON.stringify(buildMetricsPayload(chunk, identity, startedAt, time));
      if (Buffer.byteLength(body, "utf8") > maxRequestBytes) {
        failures += 1;
        continue;
      }
      await post("/v1/metrics", body);
      exports += 1;
    }
  };

  return {
    recordSpan(span) {
      if (spans.length >= maxSpans) {
        droppedSpans += 1;
        return;
      }
      spans.push({ ...span, attributes: filterAttributes(span.attributes) });
    },
    recordMetric(name, kind, unit, value, attributes) {
      const filtered = filterAttributes(attributes);
      const key = `${name}|${JSON.stringify(filtered)}`;
      const existing = series.get(key);
      if (existing === undefined) {
        if (series.size >= maxSeries) {
          droppedSeries += 1;
          return;
        }
        const next: SeriesState = { name, kind, unit, attributes: filtered, values: [value] };
        series.set(key, next);
        return;
      }
      // Per-series values are bounded; telemetry drops the excess silently.
      if (existing.values.length >= maxValuesPerSeries) return;
      existing.values.push(value);
    },
    flush() {
      if (pending !== null) return pending;
      pending = send().catch(() => { failures += 1; }).finally(() => { pending = null; });
      return pending;
    },
    diagnostics: () => ({
      enabled: true,
      code: null,
      spans: spans.length,
      series: series.size,
      droppedSpans,
      droppedSeries,
      exports,
      failures,
    }),
  };
}

function disabled(code: string): TelemetryExporter {
  return {
    recordSpan: () => undefined,
    recordMetric: () => undefined,
    flush: async () => undefined,
    diagnostics: () => ({ enabled: false, code, spans: 0, series: 0, droppedSpans: 0, droppedSeries: 0, exports: 0, failures: 0 }),
  };
}

function nano(milliseconds: number): string {
  return `${Math.max(0, Math.floor(milliseconds))}000000`;
}
