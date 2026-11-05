export type AttributeValue = string | number | boolean | null;

export interface FinishedSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly startUnixNano: string;
  readonly endUnixNano: string;
  readonly status: "ok" | "error";
  readonly attributes: Readonly<Record<string, AttributeValue>>;
}

export interface MetricSeries {
  readonly name: string;
  readonly unit: string;
  readonly kind: "sum" | "histogram";
  readonly attributes: Readonly<Record<string, AttributeValue>>;
  readonly values: readonly number[];
}

export interface ExporterDiagnostics {
  readonly enabled: boolean;
  readonly code: string | null;
  readonly spans: number;
  readonly series: number;
  readonly droppedSpans: number;
  readonly droppedSeries: number;
  readonly exports: number;
  readonly failures: number;
}

/** Sink for finished spans and metric samples; implementations are best effort. */
export interface TelemetryExporter {
  recordSpan(span: FinishedSpan): void;
  recordMetric(
    name: string,
    kind: "sum" | "histogram",
    unit: string,
    value: number,
    attributes: Readonly<Record<string, AttributeValue>>,
  ): void;
  flush(): Promise<void>;
  diagnostics(): ExporterDiagnostics;
}
