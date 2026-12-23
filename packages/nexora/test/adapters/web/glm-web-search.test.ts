import { afterEach, describe, expect, it, vi } from "vitest";

import { SafeCredentialProvider } from "../../../src/adapters/credentials/safe-credential-provider.js";
import { GlmWebSearchBackend } from "../../../src/adapters/web/glm-web-search.js";
import { WebSearchBackendError } from "../../../src/ports/web-search.js";

function backend(options: Partial<ConstructorParameters<typeof GlmWebSearchBackend>[0]> = {}) {
  const credentialProvider = options.credentialProvider ?? new SafeCredentialProvider({
    env: { ZHIPU_API_KEY: "sk-glm-test-key" },
    envNames: { glm: "ZHIPU_API_KEY" },
  });
  return new GlmWebSearchBackend({ credentialProvider, credentialRef: "glm", ...options });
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

describe("GlmWebSearchBackend.search", () => {
  it("sends the documented request body, bearer credential, and default search_std engine", async () => {
    const fetchMock = stubFetch({ search_result: [] });

    const result = await backend().search("glm pricing", { count: 3 }, new AbortController().signal);

    const { url, init } = callAt(fetchMock);
    expect(url).toBe("https://open.bigmodel.cn/api/paas/v4/web_search");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer sk-glm-test-key" });
    expect(JSON.parse(String(init.body))).toEqual({
      search_query: "glm pricing",
      search_engine: "search_std",
      count: 3,
      content_size: "high",
    });
    expect(result).toEqual({ results: [] });
  });

  it("honours a custom baseUrl and searchEngine without duplicating the version path", async () => {
    const fetchMock = stubFetch({ search_result: [] });

    await backend({ baseUrl: "https://api.z.ai/api/paas/v4/", searchEngine: "search_pro_quark" })
      .search("q", { count: 1 }, new AbortController().signal);

    const { url, init } = callAt(fetchMock);
    expect(url).toBe("https://api.z.ai/api/paas/v4/web_search");
    expect(JSON.parse(String(init.body))).toEqual({
      search_query: "q",
      search_engine: "search_pro_quark",
      count: 1,
      content_size: "high",
    });
  });

  it("clamps count into the 1..50 API range", async () => {
    const fetchMock = stubFetch({ search_result: [] });
    const client = backend();

    await client.search("low", { count: 0 }, new AbortController().signal);
    await client.search("high", { count: 99 }, new AbortController().signal);

    expect(JSON.parse(String(callAt(fetchMock, 0).init.body))).toMatchObject({ count: 1 });
    expect(JSON.parse(String(callAt(fetchMock, 1).init.body))).toMatchObject({ count: 50 });
  });

  it("maps search_result fields and preserves source attribution", async () => {
    stubFetch({
      search_result: [
        {
          title: "GLM Search API",
          content: "Search result content",
          link: "https://example.com/glm",
          media: "Example Media",
          publish_date: "2026-12-01",
        },
      ],
    });

    const result = await backend().search("glm", { count: 1 }, new AbortController().signal);

    expect(result.results).toEqual([
      {
        title: "GLM Search API",
        url: "https://example.com/glm",
        snippet: "Search result content",
        siteName: "Example Media",
        date: "2026-12-01",
      },
    ]);
  });

  it("truncates snippets on UTF-8 code points", async () => {
    const content = "a".repeat(20) + "é".repeat(20);
    stubFetch({ search_result: [{ title: "t", content, link: "https://example.com", media: "m" }] });

    const result = await backend({ maxTextBytes: 25 }).search("q", { count: 1 }, new AbortController().signal);

    const snippet = result.results[0]!.snippet;
    expect(snippet.startsWith("a".repeat(20))).toBe(true);
    expect(Buffer.byteLength(snippet, "utf8")).toBeLessThanOrEqual(25);
    expect(snippet.length).toBeLessThan(content.length);
  });

  it("rejects missing/non-array search_result payloads and non-object entries", async () => {
    stubFetch({ search_result: "nope" });
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });

    stubFetch({});
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });

    stubFetch({ search_result: [null] });
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
  });

  it("classifies HTTP, invalid JSON, abort, and network failures", async () => {
    stubFetch({ error: "unauthorized" }, 401);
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
      envNames: { glm: "ZHIPU_API_KEY" },
    });
    await expect(backend({ credentialProvider }).search("q", { count: 1 }, new AbortController().signal))
      .rejects.toBeInstanceOf(WebSearchBackendError);
    await expect(backend({ credentialProvider }).search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_credential_missing" });
  });
});

describe("GlmWebSearchBackend.fetch", () => {
  it("sends the reader request body and truncates oversized content on code points", async () => {
    const content = "a".repeat(500) + "é".repeat(500);
    const fetchMock = stubFetch({ reader_result: { title: "Page", content } });

    const result = await backend({ maxContentBytes: 600 }).fetch("https://example.com/page", new AbortController().signal);

    const { url, init } = callAt(fetchMock);
    expect(url).toBe("https://open.bigmodel.cn/api/paas/v4/reader");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer sk-glm-test-key" });
    expect(JSON.parse(String(init.body))).toEqual({
      url: "https://example.com/page",
      return_format: "markdown",
      timeout: 20,
    });
    expect(result.title).toBe("Page");
    expect(result.content.startsWith("a".repeat(500))).toBe(true);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(600);
    expect(result.content.length).toBeLessThan(1000);
  });

  it("uses a custom baseUrl for the reader endpoint", async () => {
    const fetchMock = stubFetch({ reader_result: { title: "Intl", content: "ok" } });

    await backend({ baseUrl: "https://api.z.ai/api/paas/v4" }).fetch("https://example.com/intl", new AbortController().signal);

    expect(callAt(fetchMock).url).toBe("https://api.z.ai/api/paas/v4/reader");
  });

  it("rejects missing or malformed reader_result payloads", async () => {
    stubFetch({});
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });

    stubFetch({ reader_result: null });
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
  });

  it("classifies HTTP, invalid JSON, abort, network, and credential failures", async () => {
    stubFetch({ error: "boom" }, 500);
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_http_error" });

    vi.stubGlobal("fetch", vi.fn(async () => new Response("not-json", { status: 200 })));
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });

    const aborted = new AbortController();
    aborted.abort();
    await expect(backend().fetch("https://example.com", aborted.signal))
      .rejects.toMatchObject({ code: "web_search_aborted" });

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_fetch_failed" });

    const credentialProvider = new SafeCredentialProvider({
      env: {},
      envNames: { glm: "ZHIPU_API_KEY" },
    });
    await expect(backend({ credentialProvider }).fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_credential_missing" });
  });
});

describe("GlmWebSearchBackend capability declaration", () => {
  it("declares available when the key is present and unavailable when missing", () => {
    expect(backend().available).toBe(true);
    const missing = backend({
      credentialProvider: new SafeCredentialProvider({ env: {}, envNames: { glm: "ZHIPU_API_KEY" } }),
    });
    expect(missing.available).toBe(false);
  });

  it("declares search and fetch capabilities", () => {
    expect(backend().capabilities).toEqual({ search: true, fetch: true });
  });
});
