import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * Bounded fetch for every outbound MCP HTTP request (the MCP endpoint itself
 * and, for OAuth servers, authorization-server discovery, registration and token
 * requests): redirects are errors, no ambient credentials, and a hard timeout.
 */
export function boundedFetch(timeoutMs: number): FetchLike {
  return async (url, init) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("MCP request timed out")), timeoutMs);
    timer.unref?.();
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    try {
      return await globalThis.fetch(url, { ...init, signal, redirect: "error", credentials: "omit" });
    } finally {
      clearTimeout(timer);
    }
  };
}
