import { describe, expect, it, vi } from "vitest";

import { createWebFetchTool } from "../../../src/adapters/tools/web-fetch-tool.js";
import { WebSearchBudget } from "../../../src/adapters/tools/web-search-common.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { type WebSearchBackend } from "../../../src/ports/web-search.js";

function fakeBackend(overrides: Partial<WebSearchBackend> = {}): WebSearchBackend {
  return {
    available: true,
    capabilities: { search: true, fetch: true },
    search: vi.fn(async () => ({ results: [] })),
    fetch: vi.fn(async () => ({ title: "Page", content: "markdown content" })),
    ...overrides,
  };
}

const signal = () => new AbortController().signal;

describe("createWebFetchTool", () => {
  it("registers with read sideEffect and the web-search backend", () => {
    const registry = new ToolRegistry();
    registry.register(createWebFetchTool({ backend: fakeBackend(), budget: new WebSearchBudget() }));
    const tool = registry.snapshot().resolve("web_fetch")!;
    expect(tool).toMatchObject({ sideEffect: "read", backend: { kind: "web-search", revision: "deepseek-web:v1" } });
  });

  it("accepts http/https and rejects embedded credentials and other schemes", () => {
    const tool = createWebFetchTool({ backend: fakeBackend(), budget: new WebSearchBudget() });
    expect(tool.input.parse({ url: "https://example.com/page" })).toEqual({ url: "https://example.com/page" });
    expect(tool.input.parse({ url: "http://example.com/page" })).toEqual({ url: "http://example.com/page" });
    expect(() => tool.input.parse({ url: "https://user:pass@example.com/" })).toThrow();
    expect(() => tool.input.parse({ url: "file:///etc/passwd" })).toThrow();
    expect(() => tool.input.parse({ url: "javascript:alert(1)" })).toThrow();
    expect(() => tool.input.parse({ url: "not a url" })).toThrow();
    expect(() => tool.input.parse({})).toThrow();
    expect(() => tool.input.parse({ url: "https://example.com", extra: 1 })).toThrow();
  });

  it("echoes the url as source attribution alongside title and content", async () => {
    const tool = createWebFetchTool({ backend: fakeBackend(), budget: new WebSearchBudget() });
    await expect(tool.execute({ url: "https://example.com/page" }, { signal: signal() })).resolves.toEqual({
      url: "https://example.com/page",
      title: "Page",
      content: "markdown content",
    });
  });

  it("fails closed when the backend does not support fetch", async () => {
    const { fetch: _fetch, ...searchOnly } = fakeBackend();
    const tool = createWebFetchTool({
      backend: { ...searchOnly, capabilities: { search: true, fetch: false } },
      budget: new WebSearchBudget(),
    });
    await expect(tool.execute({ url: "https://example.com" }, { signal: signal() }))
      .resolves.toEqual({ error: { code: "web_fetch_failed" } });
  });

  it("fails closed when the allow-web-search consent is absent", async () => {
    const tool = createWebFetchTool({ backend: fakeBackend(), budget: new WebSearchBudget(), allowWebSearch: false });
    await expect(tool.execute({ url: "https://example.com" }, { signal: signal() }))
      .resolves.toEqual({ error: { code: "web_search_network_not_allowed" } });
  });

  it("enforces the per-turn fetch cap and fails closed", async () => {
    const budget = new WebSearchBudget({ maxSearch: 5, maxFetch: 2 });
    const tool = createWebFetchTool({ backend: fakeBackend(), budget });
    await tool.execute({ url: "https://a.example" }, { signal: signal() });
    await tool.execute({ url: "https://b.example" }, { signal: signal() });
    await expect(tool.execute({ url: "https://c.example" }, { signal: signal() }))
      .resolves.toEqual({ error: { code: "web_fetch_limit_exceeded" } });
  });
});
