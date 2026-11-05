import { randomBytes } from "node:crypto";

import type { ExporterDiagnostics, TelemetryExporter } from "../../ports/telemetry-exporter.js";
import type { Telemetry, TelemetryAttributes, TelemetrySpan, TelemetrySpanStatus } from "../../ports/telemetry.js";

export interface TelemetryRuntimeOptions {
  readonly exporter: TelemetryExporter;
  readonly now?: () => number;
  /** Test seam: deterministic trace/span ids. */
  readonly randomId?: (bytes: number) => string;
}

export interface TelemetryRuntime extends Telemetry {
  flush(): Promise<void>;
  diagnostics(): ExporterDiagnostics;
}

interface MetricDefinition {
  readonly kind: "sum" | "histogram";
  readonly unit: string;
}

const metricDefinitions: Readonly<Record<string, MetricDefinition>> = Object.freeze({
  "nexora.turn.duration": { kind: "histogram", unit: "ms" },
  "nexora.model.request.duration": { kind: "histogram", unit: "ms" },
  "nexora.tool.execution.duration": { kind: "histogram", unit: "ms" },
  "nexora.model.retries": { kind: "sum", unit: "1" },
  "nexora.model.tokens": { kind: "sum", unit: "1" },
});

function nano(milliseconds: number): string {
  return `${Math.max(0, Math.floor(milliseconds))}000000`;
}

/**
 * Bridges the Telemetry port to an exporter: ids are generated here, timestamps
 * are monotonic per span, and metric names map to fixed kinds and units. The
 * exporter owns bounds and failure isolation.
 */
export function createTelemetryRuntime(options: TelemetryRuntimeOptions): TelemetryRuntime {
  const now = options.now ?? (() => Date.now());
  const newId = options.randomId ?? ((bytes: number) => randomBytes(bytes).toString("hex"));
  const exporter = options.exporter;

  const startSpan = (name: string, attributes: TelemetryAttributes = {}, parent?: TelemetrySpan): TelemetrySpan => {
    const traceId = parent?.traceId ?? newId(16);
    const spanId = newId(8);
    const started = now();
    let ended = false;
    const span: TelemetrySpan = {
      traceId,
      spanId,
      end(status: TelemetrySpanStatus, endAttributes: TelemetryAttributes = {}) {
        if (ended) return;
        ended = true;
        exporter.recordSpan({
          traceId,
          spanId,
          parentSpanId: parent?.spanId ?? null,
          name,
          startUnixNano: nano(started),
          endUnixNano: nano(now()),
          status,
          attributes: { ...attributes, ...endAttributes },
        });
      },
      child: (childName, childAttributes = {}) => startSpan(childName, childAttributes, span),
    };
    return span;
  };

  return {
    startSpan: (name, attributes) => startSpan(name, attributes),
    counter(name, value = 1, attributes = {}) {
      const definition = metricDefinitions[name] ?? { kind: "sum" as const, unit: "1" };
      exporter.recordMetric(name, definition.kind, definition.unit, value, attributes);
    },
    histogram(name, value, attributes = {}) {
      const definition = metricDefinitions[name] ?? { kind: "histogram" as const, unit: "ms" };
      exporter.recordMetric(name, definition.kind, definition.unit, value, attributes);
    },
    flush: () => exporter.flush(),
    diagnostics: () => exporter.diagnostics(),
  };
}
