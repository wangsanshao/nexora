/**
 * Opt-in telemetry port.
 *
 * Telemetry is diagnostic, never authoritative: an exporter that is slow, down
 * or misconfigured must not fail a Turn, block shutdown or retain the process.
 * Implementations filter attributes by the `otel` audience policy, so Thread,
 * Turn, Step and Call ids never become span attributes or metric labels.
 */

export type TelemetryAttributes = Readonly<Record<string, string | number | boolean | null>>;

export type TelemetrySpanStatus = "ok" | "error";

export interface TelemetrySpan {
  readonly traceId: string;
  readonly spanId: string;
  end(status: TelemetrySpanStatus, attributes?: TelemetryAttributes): void;
  child(name: string, attributes?: TelemetryAttributes): TelemetrySpan;
}

export interface Telemetry {
  startSpan(name: string, attributes?: TelemetryAttributes): TelemetrySpan;
  counter(name: string, value?: number, attributes?: TelemetryAttributes): void;
  histogram(name: string, value: number, attributes?: TelemetryAttributes): void;
}

const noop = (): void => undefined;

const nullSpan: TelemetrySpan = Object.freeze({
  traceId: "0".repeat(32),
  spanId: "0".repeat(16),
  end: noop,
  child: () => nullSpan,
});

/** Explicitly disabled telemetry; the default when no endpoint is configured. */
export const nullTelemetry: Telemetry = Object.freeze({
  startSpan: () => nullSpan,
  counter: noop,
  histogram: noop,
});

export const nullTelemetrySpan = nullSpan;
