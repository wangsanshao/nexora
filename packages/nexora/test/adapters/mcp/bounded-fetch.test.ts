import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { boundedFetch } from "../../../src/adapters/mcp/bounded-fetch.js";

/**
 * Every outbound MCP HTTP request (the endpoint itself and, for OAuth servers,
 * discovery, registration and token requests) runs through `boundedFetch`: no
 * ambient credentials, redirects are errors, and a hard timeout.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("boundedFetch", () => {
  it("sends no ambient credentials and treats redirects as errors", async () => {
    const fetchSpy = vi.fn(async (_url: string | URL, init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    const response = await boundedFetch(1_000)("https://mcp.example.com/mcp", { method: "POST" });
    expect(response.status).toBe(200);

    const [, init] = fetchSpy.mock.calls[0]!;
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    // The bounded fetch also composes the caller's signal with its own timeout.
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborts a request that outlives its timeout", async () => {
    const server: Server = createServer(() => {
      // Never respond: the client's own timeout must end the request.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(boundedFetch(50)(`http://127.0.0.1:${port}/hang`)).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
