/**
 * Local structured logging port.
 *
 * Logs are an operational channel, not a product surface: they never own
 * stdout, never carry model or file content by default, and a failing sink
 * must not fail a Turn. Implementations are expected to bind identifiers with
 * `child()` and to drop everything the audience policy does not allow.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export const logLevels: readonly LogLevel[] = Object.freeze(["debug", "info", "warn", "error"]);

export function logLevelRank(level: LogLevel): number {
  return logLevels.indexOf(level);
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (logLevels as readonly string[]).includes(value);
}

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  /** Binds identifiers (threadId, turnId, stepId, callId) for this and later children. */
  child(bindings: LogFields): Logger;
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields, error?: unknown): void;
}

const noop = (): void => undefined;

/** Explicitly disabled logging; used when no sink should exist at all. */
export const nullLogger: Logger = Object.freeze({
  child: () => nullLogger,
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
});
