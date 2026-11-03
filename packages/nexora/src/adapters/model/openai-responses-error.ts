import type { ModelProviderFailure } from "../../ports/model-provider.js";

export const openAiMaxErrorBodyBytes = 64 * 1024;
export const openAiMaxRetryAfterMs = 300_000;

const maxStableMetadataBytes = 128;
const stableMetadataPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const serviceTierPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const textEncoder = new TextEncoder();

export type OpenAiHttpFailure = Extract<ModelProviderFailure, { readonly kind: "http" }>;

/**
 * Statuses worth another attempt. Redirects are never retryable: the transport
 * refuses to follow them, so retrying would only replay the same redirect.
 */
export function isRetryableOpenAiStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

export interface OpenAiHttpFailureInput {
  readonly status: number;
  readonly requestId: string | null;
  readonly providerCode: string | null;
  readonly retryAfterMs: number | null;
}

export function openAiHttpFailure(input: OpenAiHttpFailureInput): OpenAiHttpFailure {
  return {
    kind: "http",
    status: input.status,
    retryable: isRetryableOpenAiStatus(input.status),
    requestId: input.requestId,
    ...(input.providerCode === null ? {} : { providerCode: input.providerCode }),
    ...(input.retryAfterMs === null ? {} : { retryAfterMs: input.retryAfterMs }),
  };
}

export interface OpenAiErrorEnvelope {
  readonly code: string | null;
  readonly type: string | null;
}

/**
 * Reads the machine-readable parts of a bounded error body.
 *
 * The provider's `message` and `param` are deliberately never returned: they
 * are free-form text that can quote the prompt and would otherwise reach
 * `DomainFailure.message` through `ModelProviderError.message`.
 */
export function parseOpenAiErrorEnvelope(body: string): OpenAiErrorEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { code: null, type: null };
  }
  if (typeof parsed !== "object" || parsed === null) return { code: null, type: null };
  const root = parsed as Record<string, unknown>;
  const error = typeof root.error === "object" && root.error !== null ? (root.error as Record<string, unknown>) : root;
  return {
    code: stringOrNull(error.code),
    type: stringOrNull(error.type),
  };
}

export function sanitizeProviderCode(value: string | null | undefined): string | null {
  return sanitizeStableMetadata(value);
}

export function sanitizeRequestId(value: string | null | undefined): string | null {
  return sanitizeStableMetadata(value);
}

/**
 * Billing tiers are short provider tokens (`default`, `flex`, `priority`, ...).
 * Unknown values are kept so a new tier does not need a code change; malformed
 * ones become null rather than reaching a durable record.
 */
export function sanitizeServiceTier(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !serviceTierPattern.test(value)) return null;
  return value;
}

/**
 * Parses `retry-after` as either delta-seconds or an HTTP date, clamped to a
 * bounded window so a hostile header cannot park a Turn for days.
 */
export function readRetryAfterMs(value: string | null | undefined, nowMs: number): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds)) return null;
    return Math.min(seconds * 1_000, openAiMaxRetryAfterMs);
  }
  // Require a month name or `GMT`: `Date.parse` happily turns numeric junk such
  // as "-5" into a date far in the past.
  if (!/[A-Za-z]/.test(trimmed)) return null;
  const absolute = Date.parse(trimmed);
  if (!Number.isFinite(absolute)) return null;
  return Math.min(Math.max(absolute - nowMs, 0), openAiMaxRetryAfterMs);
}

function sanitizeStableMetadata(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value.length > maxStableMetadataBytes) return null;
  if (textEncoder.encode(value).byteLength > maxStableMetadataBytes) return null;
  return stableMetadataPattern.test(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
