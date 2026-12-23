import { afterEach, describe, expect, it, vi } from "vitest";

import { SafeCredentialProvider } from "../../../src/adapters/credentials/safe-credential-provider.js";
import { KimiWebSearchBackend } from "../../../src/adapters/web/kimi-web-search.js";
import { WebSearchBackendError } from "../../../src/ports/web-search.js";

function backend(options: Partial<ConstructorParameters<typeof KimiWebSearchBackend>[0]> = {}) {
  const credentialProvider = options.credentialProvider ?? new SafeCredentialProvider({
    env: { MOONSHOT_API_KEY: "sk-test-key" },
    envNames: { moonshot: "MOONSHOT_API_KEY" },
  });
  return new KimiWebSearchBackend({ credentialProvider, credentialRef: "moonshot", ...options });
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

function firstCall(fetchMock: ReturnType<typeof vi.fn>): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls[0]!;
  return { url: call[0] as string, init: call[1] as RequestInit };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("KimiWebSearchBackend.search", () => {
  it("sends the documented request body and bearer credential", async () => {
    const fetchMock = stubFetch({ search_results: [] });

    const result = await backend().search("kimi pricing", { count: 3 }, new AbortController().signal);

    const { url, init } = firstCall(fetchMock);
    expect(url).toBe("https://api.moonshot.cn/v1/tools/search");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer sk-test-key" });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual({ text_query: "kimi pricing", limit: 3 });
    expect(result).toEqual({ results: [] });
  });

  it("clamps limit into the 1..20 API range and honors a custom baseUrl", async () => {
    const fetchMock = stubFetch({ search_results: [] });

    await backend({ baseUrl: "https://search.moonshot.example/" }).search("q", { count: 99 }, new AbortController().signal);
    await backend({ baseUrl: "https://search.moonshot.example/" }).search("q", { count: 0 }, new AbortController().signal);

    const first = firstCall(fetchMock);
    expect(first.url).toBe("https://search.moonshot.example/v1/tools/search");
    expect(JSON.parse(String(first.init.body))).toEqual({ text_query: "q", limit: 20 });
    const second = fetchMock.mock.calls[1]! as unknown as [string, RequestInit];
    expect(JSON.parse(String(second[1].body))).toEqual({ text_query: "q", limit: 1 });
  });

  it("maps search_results fields and preserves source attribution", async () => {
    stubFetch({
      search_results: [
        {
          title: "Kimi API",
          url: "https://platform.moonshot.cn/docs",
          snippet: "Snippet text",
          text: "Full text",
          site_name: "Moonshot",
          date: "2026-12-01",
          authority: 0.9,
          mime: "text/html",
        },
      ],
    });

    const result = await backend().search("kimi", { count: 1 }, new AbortController().signal);

    expect(result.results).toEqual([
      {
        title: "Kimi API",
        url: "https://platform.moonshot.cn/docs",
        snippet: "Snippet text",
        summary: "Full text",
        siteName: "Moonshot",
        date: "2026-12-01",
        authority: 0.9,
      },
    ]);
  });

  it("prefers text for summary and falls back to snippet when text is absent", async () => {
    stubFetch({
      search_results: [
        { title: "A", url: "https://a.example", snippet: "Only snippet", text: "Preferred text" },
        { title: "B", url: "https://b.example", snippet: "Fallback snippet" },
        { title: "C", url: "https://c.example", snippet: 42, text: null, authority: "high", date: 7 },
      ],
    });

    const result = await backend().search("q", { count: 3 }, new AbortController().signal);

    expect(result.results).toEqual([
      { title: "A", url: "https://a.example", snippet: "Only snippet", summary: "Preferred text" },
      { title: "B", url: "https://b.example", snippet: "Fallback snippet", summary: "Fallback snippet" },
      { title: "C", url: "https://c.example", snippet: "" },
    ]);
  });

  it("truncates snippet and text on UTF-8 boundaries", async () => {
    stubFetch({
      search_results: [
        { title: "T", url: "https://example.com", snippet: "a".repeat(30) + "é".repeat(10), text: "b".repeat(20) + "é".repeat(10) },
      ],
    });

    const result = await backend({ maxTextBytes: 12 }).search("q", { count: 1 }, new AbortController().signal);
    const [item] = result.results;
    expect(Buffer.byteLength(item!.snippet, "utf8")).toBeLessThanOrEqual(12);
    expect(Buffer.byteLength(item!.summary!, "utf8")).toBeLessThanOrEqual(12);
    expect(item!.snippet).toBe("a".repeat(12));
    expect(item!.summary).toBe("b".repeat(12));
  });

  it("rejects a missing or non-array search_results payload", async () => {
    stubFetch({});
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
    stubFetch({ search_results: "nope" });
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
    stubFetch([]);
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
  });

  it("rejects a non-object result entry", async () => {
    stubFetch({ search_results: ["nope"] });
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
  });

  it("maps a non-2xx response to a fixed http error code", async () => {
    stubFetch({}, 429);
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_http_error" });
  });

  it("maps invalid JSON to web_search_invalid_response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })));
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
  });

  it("maps network failures to web_search_failed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_failed" });
  });

  it("maps an aborted signal to web_search_aborted", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      controller.abort();
      throw new Error("aborted");
    }));
    await expect(backend().search("q", { count: 1 }, controller.signal))
      .rejects.toMatchObject({ code: "web_search_aborted" });
  });

  it("fails with a fixed code when the credential is missing", async () => {
    const credentialProvider = new SafeCredentialProvider({ env: {}, envNames: { moonshot: "MOONSHOT_API_KEY" } });
    await expect(backend({ credentialProvider }).search("q", { count: 1 }, new AbortController().signal))
      .rejects.toBeInstanceOf(WebSearchBackendError);
    await expect(backend({ credentialProvider }).search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_credential_missing" });
  });
});

describe("KimiWebSearchBackend.fetch", () => {
  it("sends the url body and maps markdown to content", async () => {
    const fetchMock = stubFetch({ title: "Page", markdown: "# Hello\n\nBody" });

    const result = await backend().fetch("https://example.com/page", new AbortController().signal);

    const { url, init } = firstCall(fetchMock);
    expect(url).toBe("https://api.moonshot.cn/v1/tools/fetch");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer sk-test-key" });
    expect(JSON.parse(String(init.body))).toEqual({ url: "https://example.com/page" });
    expect(result).toEqual({ title: "Page", content: "# Hello\n\nBody" });
  });

  it("truncates oversized content on code points", async () => {
    const markdown = "a".repeat(500) + "é".repeat(500);
    stubFetch({ title: "Page", markdown });

    const result = await backend({ maxContentBytes: 600 }).fetch("https://example.com/page", new AbortController().signal);

    expect(result.title).toBe("Page");
    expect(result.content.startsWith("a".repeat(500))).toBe(true);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(600);
    expect(result.content.length).toBeLessThan(1000);
  });

  it("rejects an invalid fetch payload", async () => {
    stubFetch({ title: "Page" });
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
    stubFetch(null);
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
  });

  it("maps non-2xx fetch responses to web_search_http_error", async () => {
    stubFetch({}, 404);
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_http_error" });
  });

  it("maps fetch network failures to web_fetch_failed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    await expect(backend().fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_fetch_failed" });
  });

  it("fails with a fixed code when the credential is missing", async () => {
    const credentialProvider = new SafeCredentialProvider({ env: {}, envNames: { moonshot: "MOONSHOT_API_KEY" } });
    await expect(backend({ credentialProvider }).fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_credential_missing" });
  });
});

describe("KimiWebSearchBackend capability declaration", () => {
  it("declares available when the key is present and unavailable when missing", () => {
    expect(backend().available).toBe(true);
    const missing = backend({
      credentialProvider: new SafeCredentialProvider({ env: {}, envNames: { moonshot: "MOONSHOT_API_KEY" } }),
    });
    expect(missing.available).toBe(false);
  });

  it("declares search and fetch capabilities", () => {
    expect(backend().capabilities).toEqual({ search: true, fetch: true });
  });

  it("defaults credentialRef to the provider ref passed in, not a hardcoded vendor id", () => {
    const credentialProvider = new SafeCredentialProvider({
      env: { CUSTOM_KIMI_KEY: "sk-custom" },
      envNames: { "custom-kimi": "CUSTOM_KIMI_KEY" },
    });
    const custom = new KimiWebSearchBackend({ credentialProvider, credentialRef: "custom-kimi" });
    expect(custom.available).toBe(true);
    expect(backend({ credentialProvider }).available).toBe(false);
  });
});
