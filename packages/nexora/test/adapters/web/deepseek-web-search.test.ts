import { afterEach, describe, expect, it, vi } from "vitest";

import { SafeCredentialProvider } from "../../../src/adapters/credentials/safe-credential-provider.js";
import { DeepSeekWebSearchBackend } from "../../../src/adapters/web/deepseek-web-search.js";
import { WebSearchBackendError } from "../../../src/ports/web-search.js";

function backend(options: Partial<ConstructorParameters<typeof DeepSeekWebSearchBackend>[0]> = {}) {
  const credentialProvider = options.credentialProvider ?? new SafeCredentialProvider({
    env: { DEEPSEEK_API_KEY: "sk-test-key" },
    envNames: { deepseek: "DEEPSEEK_API_KEY" },
  });
  return new DeepSeekWebSearchBackend({ credentialProvider, credentialRef: "deepseek", ...options });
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

describe("DeepSeekWebSearchBackend.search", () => {
  it("sends the documented request body and bearer credential", async () => {
    const fetchMock = stubFetch({ results: [] });

    const result = await backend().search("deepseek pricing", { count: 3 }, new AbortController().signal);

    const { url, init } = firstCall(fetchMock);
    expect(url).toBe("https://api.deepseek.com/v1/tools/search");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer sk-test-key" });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual({ query: "deepseek pricing", count: 3, need_content: false });
    expect(result).toEqual({ results: [] });
  });

  it("maps result fields and preserves source attribution", async () => {
    stubFetch({
      results: [
        {
          rerank_score: 0.99,
          title: "DeepSeek API Pricing",
          url: "https://api-docs.deepseek.com/pricing",
          snippet: "Pricing page",
          summary: "Summary text",
          site_name: "DeepSeek",
          date: "2026-12-01",
          authority: 0.9,
        },
      ],
    });

    const result = await backend().search("pricing", { count: 1 }, new AbortController().signal);

    expect(result.results).toEqual([
      {
        title: "DeepSeek API Pricing",
        url: "https://api-docs.deepseek.com/pricing",
        snippet: "Pricing page",
        summary: "Summary text",
        siteName: "DeepSeek",
        date: "2026-12-01",
        authority: 0.9,
      },
    ]);
  });

  it("rejects a non-array results payload", async () => {
    stubFetch({ results: "nope" });
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
  });

  it("maps a non-2xx response to a fixed http error code", async () => {
    stubFetch({}, 401);
    await expect(backend().search("q", { count: 1 }, new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_http_error" });
  });
});

describe("DeepSeekWebSearchBackend.fetch", () => {
  it("sends the url body and truncates oversized content on code points", async () => {
    const content = "a".repeat(500) + "é".repeat(500);
    const fetchMock = stubFetch({ title: "Page", content });

    const result = await backend({ maxContentBytes: 600 }).fetch("https://example.com/page", new AbortController().signal);

    const { url, init } = firstCall(fetchMock);
    expect(url).toBe("https://api.deepseek.com/v1/tools/fetch");
    expect(JSON.parse(String(init.body))).toEqual({ url: "https://example.com/page" });
    expect(result.title).toBe("Page");
    // 600 bytes: the 500 ASCII "a" survive, then multi-byte "é" fills the remainder
    // without splitting a character; the rest is dropped.
    expect(result.content.startsWith("a".repeat(500))).toBe(true);
    expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(600);
    expect(result.content.length).toBeLessThan(1000);
  });

  it("fails with a fixed code when the credential is missing", async () => {
    const credentialProvider = new SafeCredentialProvider({
      env: {},
      envNames: { deepseek: "DEEPSEEK_API_KEY" },
    });
    await expect(backend({ credentialProvider }).fetch("https://example.com", new AbortController().signal))
      .rejects.toBeInstanceOf(WebSearchBackendError);
    await expect(backend({ credentialProvider }).fetch("https://example.com", new AbortController().signal))
      .rejects.toMatchObject({ code: "web_search_credential_missing" });
  });
});

describe("DeepSeekWebSearchBackend capability declaration", () => {
  it("declares available when the key is present and unavailable when missing", () => {
    expect(backend().available).toBe(true);
    const missing = backend({
      credentialProvider: new SafeCredentialProvider({ env: {}, envNames: { deepseek: "DEEPSEEK_API_KEY" } }),
    });
    expect(missing.available).toBe(false);
  });

  it("declares search and fetch capabilities", () => {
    expect(backend().capabilities).toEqual({ search: true, fetch: true });
  });
});
