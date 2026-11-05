import { isTelemetryAttributeKey } from "../../domain/log-record.js";
import type { AttributeValue, FinishedSpan, MetricSeries } from "../../ports/telemetry-exporter.js";

export interface ResourceIdentity {
  readonly serviceName: string;
  readonly version: string;
}

const maxAttributes = 16;
const maxStringChars = 256;
const durationBuckets = Object.freeze([10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000]);

/** Drops every key the `otel` audience does not allow, plus empty values. */
export function filterAttributes(attributes: Readonly<Record<string, AttributeValue>>): Readonly<Record<string, AttributeValue>> {
  const result: Record<string, AttributeValue> = {};
  let kept = 0;
  for (const [key, value] of Object.entries(attributes)) {
    if (kept >= maxAttributes) break;
    if (!isTelemetryAttributeKey(key) || value === null || value === undefined) continue;
    result[key] = typeof value === "string" && value.length > maxStringChars ? `${value.slice(0, maxStringChars)}…` : value;
    kept += 1;
  }
  return result;
}

type EncodedValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };

function encodeValue(value: AttributeValue): EncodedValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  return { stringValue: String(value) };
}

export function encodeAttributes(attributes: Readonly<Record<string, AttributeValue>>): Array<{ key: string; value: EncodedValue }> {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: encodeValue(value) }));
}

function resource(identity: ResourceIdentity): { attributes: Array<{ key: string; value: EncodedValue }> } {
  return {
    attributes: encodeAttributes({
      "service.name": identity.serviceName,
      "service.version": identity.version,
    }),
  };
}

export function buildTracePayload(spans: readonly FinishedSpan[], identity: ResourceIdentity): Record<string, unknown> {
  return {
    resourceSpans: [{
      resource: resource(identity),
      scopeSpans: [{
        scope: { name: "nexora", version: identity.version },
        spans: spans.map((span) => ({
          traceId: span.traceId,
          spanId: span.spanId,
          ...(span.parentSpanId === null ? {} : { parentSpanId: span.parentSpanId }),
          name: span.name,
          kind: 1,
          startTimeUnixNano: span.startUnixNano,
          endTimeUnixNano: span.endUnixNano,
          attributes: encodeAttributes(filterAttributes(span.attributes)),
          status: { code: span.status === "ok" ? 1 : 2 },
        })),
      }],
    }],
  };
}

function metricDataPoint(series: MetricSeries, startTimeUnixNano: string, timeUnixNano: string): Record<string, unknown> {
  if (series.kind === "sum") {
    const total = series.values.reduce((sum, value) => sum + value, 0);
    return {
      attributes: encodeAttributes(filterAttributes(series.attributes)),
      startTimeUnixNano,
      timeUnixNano,
      ...(Number.isInteger(total) ? { asInt: String(total) } : { asDouble: total }),
    };
  }
  const counts = new Array<number>(durationBuckets.length + 1).fill(0);
  let sum = 0;
  for (const value of series.values) {
    sum += value;
    const found = durationBuckets.findIndex((bound) => value <= bound);
    const index = found === -1 ? durationBuckets.length : found;
    counts[index] = (counts[index] ?? 0) + 1;
  }
  return {
    attributes: encodeAttributes(filterAttributes(series.attributes)),
    startTimeUnixNano,
    timeUnixNano,
    count: series.values.length,
    sum,
    bucketCounts: counts.map((count) => String(count)),
    explicitBounds: durationBuckets,
  };
}

export function buildMetricsPayload(
  series: readonly MetricSeries[],
  identity: ResourceIdentity,
  startUnixNano: string,
  timeUnixNano: string,
): Record<string, unknown> {
  return {
    resourceMetrics: [{
      resource: resource(identity),
      scopeMetrics: [{
        scope: { name: "nexora", version: identity.version },
        metrics: series.map((entry) => ({
          name: entry.name,
          unit: entry.unit,
          ...(entry.kind === "sum"
            ? {
                sum: {
                  dataPoints: [metricDataPoint(entry, startUnixNano, timeUnixNano)],
                  aggregationTemporality: 1,
                  isMonotonic: true,
                },
              }
            : {
                histogram: {
                  dataPoints: [metricDataPoint(entry, startUnixNano, timeUnixNano)],
                  aggregationTemporality: 1,
                },
              }),
        })),
      }],
    }],
  };
}
