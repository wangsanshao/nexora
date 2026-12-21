/**
 * Minimal npm registry client for update checks.
 *
 * GET only, no credentials, no telemetry: the request carries only an Accept
 * header, drops cookies (`credentials: "omit"`), rejects redirects, and is
 * bounded by a hard timeout. The registry response is validated before any
 * version is selected.
 */

export const NEXORA_PACKAGE_NAME = "@nexora-codeworks/nexora-code";
export const NPM_REGISTRY_DOCUMENT_URL = "https://registry.npmjs.org/@nexora-codeworks%2Fnexora-code";

export interface RegistryFetchInit {
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: "error";
  readonly credentials: "omit";
  readonly signal: AbortSignal;
}

export interface RegistryFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export type RegistryFetch = (url: string, init: RegistryFetchInit) => Promise<RegistryFetchResponse>;

export interface RegistryMetadata {
  readonly distTags: Readonly<Record<string, string>>;
  readonly versions: Readonly<Record<string, unknown>>;
}

export type RegistryFetchResult =
  | { readonly ok: true; readonly metadata: RegistryMetadata }
  | { readonly ok: false; readonly reason: string };

export interface FetchRegistryMetadataOptions {
  readonly fetchImpl?: RegistryFetch;
  readonly timeoutMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMetadata(document: unknown): RegistryMetadata | undefined {
  if (!isRecord(document)) return undefined;
  const rawTags = document["dist-tags"];
  const rawVersions = document["versions"];
  if (!isRecord(rawTags) || !isRecord(rawVersions)) return undefined;
  const distTags: Record<string, string> = {};
  for (const [tag, version] of Object.entries(rawTags)) {
    if (typeof version !== "string" || version.length === 0 || version.length > 256) return undefined;
    distTags[tag] = version;
  }
  return { distTags, versions: rawVersions };
}

/** Never throws; all failures become `{ ok: false, reason }`. */
export async function fetchRegistryMetadata(options: FetchRegistryMetadataOptions): Promise<RegistryFetchResult> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as RegistryFetch);
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.trunc(options.timeoutMs) : 1_500;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ readonly timedOut: true }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve({ timedOut: true });
    }, timeoutMs);
    timer.unref?.();
  });
  const work = (async (): Promise<{ readonly document?: unknown; readonly failure?: string }> => {
    let response: RegistryFetchResponse;
    try {
      response = await fetchImpl(NPM_REGISTRY_DOCUMENT_URL, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        credentials: "omit",
        signal: controller.signal,
      });
    } catch {
      return { failure: timedOut ? "timeout" : "network_error" };
    }
    if (!response.ok) return { failure: `http_${response.status}` };
    try {
      return { document: await response.json() };
    } catch {
      return { failure: timedOut ? "timeout" : "invalid_response" };
    }
  })();
  try {
    const outcome = await Promise.race([work, timeout]);
    if ("timedOut" in outcome) return { ok: false, reason: "timeout" };
    if (outcome.failure !== undefined) return { ok: false, reason: outcome.failure };
    const metadata = parseMetadata(outcome.document);
    if (metadata === undefined) return { ok: false, reason: "invalid_response" };
    return { ok: true, metadata };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
