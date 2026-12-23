import { afterEach, describe, expect, it, vi } from "vitest";

import { SafeCredentialProvider } from "../../../src/adapters/credentials/safe-credential-provider.js";
import { StepfunWebSearchBackend } from "../../../src/adapters/web/stepfun-web-search.js";
import { WebSearchBackendError } from "../../../src/ports/web-search.js";

function backend(options: Partial<ConstructorParameters<typeof StepfunWebSearchBackend>[0]> = {}) {
  const credentialProvider = options.credentialProvider ?? new SafeCredentialProvider({
    env: { STEP_API_KEY: "sk-stepfun-test-key" },
    envNames: { stepfun: "STEP_API_KEY" },
  });
  return new StepfunWebSearchBackend({ credentialProvider, credentialRef: "stepfun", ...options });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(body: unknown, status = 200) {
  const fetchMock = vi.fn(async () => jsonResponse(body, status));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function callAt(fetchMock: ReturnType<typeof vi.fn>, index = 0): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls[index]!;
  return { url: call[0] as string, init: call[1] as RequestInit };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("StepfunWebSearchBackend.search", () => {
  it("sends POST /v1/search with bearer auth and the documented body without category by default", async () => {
    const fetchMock = stubFetch({ results: [] });

    const result = await backend().search("stepfun pricing", { count: 3 }, new AbortController().signal);

    const { url, init } = callAt(fetchMock);
    expect(url).toBe("https://api.stepfun.com/v1/search");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer sk-stepfun-test-key" });
    expect(JSON.parse(String(init.body))).toEqual({ query: "stepfun pricing", n: 3 });
    expect(result).toEqual({ results: [] });
  });

  it("honours a custom baseUrl without duplicating /v1 and sends a configured category", async () => {
    const fetchMock = stubFetch({ results: [] });

    await backend({ baseUrl: "https://api.stepfun.com/v1/", category: "programming" })
      .search("q", { count: 4 }, new AbortController().signal);

    const { url, init } = callAt(fetchMock);
    expect(url).toBe("https://api.stepfun.com/v1/search");
    expect(JSON.parse(String(init.body))).toEqual({ query: "q", n: 4, category: "programming" });
  });

  it("appends /v1/search to a baseUrl without a version suffix", async () => {
    const fetchMock = stubFetch({ results: [] });

    await backend({ baseUrl: "https://stepfun.example/proxy/" }).search("q", { count: 1 }, new AbortController().signal);

    expect(callAt(fetchMock).url).toBe("https://stepfun.example/proxy/v1/search");
  });

  it("clamps count into the 1..20 API range and falls back to 10 for non-finite counts", async () => {
    const fetchMock = stubFetch({ results: [] });
    const client = backend();

    await client.search("low", { count: 0 }, new AbortController().signal);
    await client.search("high", { count: 99 }, new AbortController().signal);
    await client.search("nan", { count: Number.NaN }, new AbortController().signal);

    expect(JSON.parse(String(callAt(fetchMock, 0).init.body))).toMatchObject({ n: 1 });
    expect(JSON.parse(String(callAt(fetchMock, 1).init.body))).toMatchObject({ n: 20 });
    expect(JSON.parse(String(callAt(fetchMock, 2).init.body))).toMatchObject({ n: 10 });
  });

  it("maps results fields, content to summary, and time to date", async () => {
    stubFetch({
      query: "stepfun",
      category: "research",
      results: [
        {
          url: "https://example.com/stepfun",
          position: 1,
          title: "StepFun Search API",
          time: "2026-12-01",
          snippet: "Search snippet",
          content: "Full content body",
        },
        {
          url: "https://example.com/second",
          title: "Second",
          snippet: "Only snippet",
        },
      ],
    });

    const result = await backend().search("stepfun", { count: 2 }, new AbortController().signal);

    expect(result.results).toEqual([
      {
        title: "StepFun Search API",
        url: "https://example.com/stepfun",
        snippet: "Search snippet",
        summary: "Full content body",
        date: "2026-12-01",
      },
      {
        title: "Second",
        url: "https://example.com/second",
        snippet: "Only snippet",
      },
    ]);
  });

  it("truncates snippet and content on UTF-8 code points", async () => {
    const snippet = "a".repeat(20) + "é".repeat(20);
    const content = "b".repeat(20) + "é".repeat(20);
    stubFetch({ results: [{ title: "t", url: "https://example.com", snippet, content, time: "2026-12-01" }] });

    const result = await backend({ maxTextBytes: 25 }).search("q", { count: 1 }, new AbortController().signal);

    const mappedSnippet = result.results[0]!.snippet;
    const mappedSummary = result.results[0]!.summary!;
    expect(mappedSnippet.startsWith("a".repeat(20))).toBe(true);
    expect(Buffer.byteLength(mappedSnippet, "utf8")).toBeLessThanOrEqual(25);
    expect(mappedSnippet.length).toBeLessThan(snippet.length);
    expect(mappedSummary.startsWith("b".repeat(20))).toBe(true);
    expect(Buffer.byteLength(mappedSummary, "utf8")).toBeLessThanOrEqual(25);
    expect(mappedSummary.length).toBeLessThan(content.length);
  });

  it("returns an empty result list for an empty results array", async () => {
    stubFetch({ query: "none", results: [] });

    await expect(backend().search("none", { count: 1 }, new AbortController().signal)).resolves.toEqual({ results: [] });
  });

  it("rejects missing/non-array results payloads and non-object entries", async () => {
    for (const payload of [{}, { results: "nope" }, { results: null }, [], "nope", null]) {
      stubFetch(payload);
      await expect(backend().search("q", { count: 1 }, new AbortController().signal))
        .rejects.toMatchObject({ code: "web_search_invalid_response" });
    }

    for (const item of [null, "nope", []]) {
      stubFetch({ results: [item] });
      await expect(backend().search("q", { count: 1 }, new AbortController().signal))
        .rejects.toMatchObject({ code: "web_search_invalid_response" });
    }
  });

  it("classifies HTTP, invalid JSON, abort, and network failures", async () => {
    stubFetch({ error: "unauthorized" }, 401);
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_http_error" });

    stubFetch({ error: "content blocked" }, 451);
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_http_error" });

    vi.stubGlobal("fetch", vi.fn(async () => new Response("not-json", { status: 200 })));
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });

    const aborted = new AbortController();
    aborted.abort();
    await expect(backend().search("q", { count: 1 }, aborted.signal))
      .rejects.toMatchObject({ code: "web_search_aborted" });

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_failed" });
  });

  it("fails with a fixed code when the credential is missing", async () => {
    const credentialProvider = new SafeCredentialProvider({
      env: {},
      envNames: { stepfun: "STEP_API_KEY" },
    });
    await expect(backend({ credentialProvider }).search("q", { count: 1 }, new AbortController().signal))
      .rejects.toBeInstanceOf(WebSearchBackendError);
    await expect(backend({ credentialProvider }).search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_credential_missing" });
  });
});

describe("StepfunWebSearchBackend capability declaration", () => {
  it("declares available when the key is present and unavailable when missing", () => {
    expect(backend().available).toBe(true);
    const missing = backend({
      credentialProvider: new SafeCredentialProvider({ env: {}, envNames: { stepfun: "STEP_API_KEY" } }),
    });
    expect(missing.available).toBe(false);
  });

  it("declares search-only capabilities and provides no fetch method", () => {
    const client = backend();
    expect(client.capabilities).toEqual({ search: true, fetch: false });
    expect("fetch" in client).toBe(false);
    expect((client as unknown as { fetch?: unknown }).fetch).toBeUndefined();
  });
});
