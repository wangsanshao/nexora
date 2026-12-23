import { describe, expect, it, vi } from "vitest";

import { createWebSearchTool } from "../../../src/adapters/tools/web-search-tool.js";
import { WebSearchBudget } from "../../../src/adapters/tools/web-search-common.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { WebSearchBackendError, type WebSearchBackend } from "../../../src/ports/web-search.js";

function fakeBackend(overrides: Partial<WebSearchBackend> = {}): WebSearchBackend {
  return {
    available: true,
    capabilities: { search: true, fetch: true },
    search: vi.fn(async () => ({
      results: [{ title: "Result", url: "https://example.com/a", snippet: "snippet", authority: 0.9 }],
    })),
    fetch: vi.fn(async () => ({ title: "Page", content: "content" })),
    ...overrides,
  };
}

const signal = () => new AbortController().signal;

describe("createWebSearchTool", () => {
  it("registers with read sideEffect and the web-search backend", () => {
    const registry = new ToolRegistry();
    registry.register(createWebSearchTool({ backend: fakeBackend(), budget: new WebSearchBudget() }));
    const tool = registry.snapshot().resolve("web_search")!;
    expect(tool).toMatchObject({ sideEffect: "read", backend: { kind: "web-search", revision: "deepseek-web:v1" } });
  });

  it("validates query and count strictly", () => {
    const tool = createWebSearchTool({ backend: fakeBackend(), budget: new WebSearchBudget() });
    expect(() => tool.input.parse({})).toThrow();
    expect(() => tool.input.parse({ query: "" })).toThrow();
    expect(() => tool.input.parse({ query: "q", count: 0 })).toThrow();
    expect(() => tool.input.parse({ query: "q", count: 11 })).toThrow();
    expect(() => tool.input.parse({ query: "q", extra: true })).toThrow();
    expect(tool.input.parse({ query: "hello" })).toEqual({ query: "hello", count: 5 });
    expect(tool.input.parse({ query: "hello", count: 3 })).toEqual({ query: "hello", count: 3 });
  });

  it("returns source-attributed results", async () => {
    const tool = createWebSearchTool({ backend: fakeBackend(), budget: new WebSearchBudget() });
    const output = await tool.execute({ query: "q", count: 3 }, { signal: signal() });
    expect(output).toEqual({
      results: [{ title: "Result", url: "https://example.com/a", snippet: "snippet", authority: 0.9 }],
    });
  });

  it("fails closed when the allow-web-search consent is absent", async () => {
    const tool = createWebSearchTool({ backend: fakeBackend(), budget: new WebSearchBudget(), allowWebSearch: false });
    await expect(tool.execute({ query: "q", count: 1 }, { signal: signal() }))
      .resolves.toEqual({ error: { code: "web_search_network_not_allowed" } });
  });

  it("enforces the per-turn search cap and fails closed", async () => {
    const budget = new WebSearchBudget({ maxSearch: 2, maxFetch: 10 });
    const tool = createWebSearchTool({ backend: fakeBackend(), budget });
    await tool.execute({ query: "q", count: 1 }, { signal: signal() });
    await tool.execute({ query: "q", count: 1 }, { signal: signal() });
    await expect(tool.execute({ query: "q", count: 1 }, { signal: signal() }))
      .resolves.toEqual({ error: { code: "web_search_limit_exceeded" } });
  });

  it("maps backend failures to fixed error codes", async () => {
    const backend = fakeBackend({
      search: vi.fn(async () => { throw new WebSearchBackendError("web_search_failed"); }),
    });
    const tool = createWebSearchTool({ backend, budget: new WebSearchBudget() });
    await expect(tool.execute({ query: "q", count: 1 }, { signal: signal() }))
      .resolves.toEqual({ error: { code: "web_search_failed" } });
  });
});
