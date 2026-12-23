import { afterEach, describe, expect, it, vi } from "vitest";

import { SafeCredentialProvider } from "../../../src/adapters/credentials/safe-credential-provider.js";
import {
  WebSearchHttpClient,
  resolveWebSearchCredential,
  truncateUtf8,
} from "../../../src/adapters/web/http-web-search.js";
import { CredentialProviderError, type CredentialProvider } from "../../../src/ports/credential-provider.js";
import { WebSearchBackendError } from "../../../src/ports/web-search.js";

function client(overrides: { env?: Record<string, string | undefined>; credentialProvider?: CredentialProvider } = {}) {
  const credentialProvider = overrides.credentialProvider ?? new SafeCredentialProvider({
    env: overrides.env ?? { DEEPSEEK_API_KEY: "sk-test-key" },
    envNames: { deepseek: "DEEPSEEK_API_KEY" },
  });
  return new WebSearchHttpClient({
    credentialProvider,
    credentialRef: "deepseek",
    baseUrl: "https://api.example.test/",
    timeoutMs: 1_000,
  });
}

const signal = () => new AbortController().signal;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WebSearchHttpClient.postJson", () => {
  it("normalizes the base URL, sends bearer auth and returns parsed JSON", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const payload = await client().postJson("/v1/search", { q: "x" }, "sk-key", signal(), "web_search_failed");

    expect(payload).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.test/v1/search");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer sk-key", "content-type": "application/json" });
  });

  it("maps non-2xx responses to web_search_http_error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    await expect(client().postJson("/v1/search", {}, "sk-key", signal(), "web_search_failed"))
      .rejects.toMatchObject({ code: "web_search_http_error" });
  });

  it("maps malformed JSON to web_search_invalid_response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })));
    await expect(client().postJson("/v1/search", {}, "sk-key", signal(), "web_search_failed"))
      .rejects.toMatchObject({ code: "web_search_invalid_response" });
  });

  it("maps network failures to the caller's failure code and aborts to web_search_aborted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("boom"); }));
    await expect(client().postJson("/v1/fetch", {}, "sk-key", signal(), "web_fetch_failed"))
      .rejects.toMatchObject({ code: "web_fetch_failed" });

    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      controller.abort();
      throw new Error("aborted");
    }));
    await expect(client().postJson("/v1/fetch", {}, "sk-key", controller.signal, "web_fetch_failed"))
      .rejects.toMatchObject({ code: "web_search_aborted" });
  });

  it("maps aborts while reading the response body to web_search_aborted", async () => {
    const controller = new AbortController();
    const response = {
      ok: true,
      async json(): Promise<unknown> {
        controller.abort();
        throw new Error("aborted");
      },
    } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn(async () => response));
    await expect(client().postJson("/v1/search", {}, "sk-key", controller.signal, "web_search_failed"))
      .rejects.toMatchObject({ code: "web_search_aborted" });
  });
});

describe("resolveWebSearchCredential", () => {
  const provider = (resolve: CredentialProvider["resolve"]): CredentialProvider => ({
    status: vi.fn(() => ({ source: "environment", status: "available", keychain: "unavailable" }) as const),
    resolve,
  });

  it.each(["missing", "invalid", "unavailable"] as const)("maps credential %s to web_search_credential_missing", async (code) => {
    const credentials = provider(async () => { throw new CredentialProviderError(code); });
    await expect(resolveWebSearchCredential(credentials, "deepseek", signal()))
      .rejects.toMatchObject({ code: "web_search_credential_missing" });
  });

  it.each(["aborted", "timeout"] as const)("maps credential %s to web_search_aborted", async (code) => {
    const credentials = provider(async () => { throw new CredentialProviderError(code); });
    await expect(resolveWebSearchCredential(credentials, "deepseek", signal()))
      .rejects.toMatchObject({ code: "web_search_aborted" });
  });

  it("maps other credential failures to web_search_failed and aborted signals to web_search_aborted", async () => {
    const denied = provider(async () => { throw new CredentialProviderError("denied"); });
    await expect(resolveWebSearchCredential(denied, "deepseek", signal()))
      .rejects.toMatchObject({ code: "web_search_failed" });

    const controller = new AbortController();
    controller.abort();
    const credentials = provider(async () => { throw new Error("boom"); });
    await expect(resolveWebSearchCredential(credentials, "deepseek", controller.signal))
      .rejects.toBeInstanceOf(WebSearchBackendError);
    await expect(resolveWebSearchCredential(credentials, "deepseek", controller.signal))
      .rejects.toMatchObject({ code: "web_search_aborted" });
  });

  it("reports availability without resolving the secret", () => {
    expect(client().available).toBe(true);
    expect(client({ env: {} }).available).toBe(false);
  });
});

describe("truncateUtf8", () => {
  it("returns the original string when within budget", () => {
    expect(truncateUtf8("hello", 5)).toEqual({ text: "hello", truncated: false });
  });

  it("never splits a multi-byte code point", () => {
    const value = "a".repeat(10) + "é".repeat(10);
    const result = truncateUtf8(value, 12);
    expect(result.truncated).toBe(true);
    expect(result.text).toBe("a".repeat(10) + "é");
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(12);
  });

  it("returns an empty string when the first character does not fit", () => {
    expect(truncateUtf8("你好", 2)).toEqual({ text: "", truncated: true });
  });
});
