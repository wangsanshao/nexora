/**
 * One-shot loopback HTTP listener that receives the OAuth authorization
 * response for `nexora mcp login`.
 *
 * - Bound to 127.0.0.1 only; connections that do not come from loopback are
 *   dropped, and the `Host` header must name exactly this listener (a page on
 *   another origin cannot reach it through DNS rebinding).
 * - Only `GET /callback?...state=<expected>` is served. The expected state is
 *   supplied by the caller and compared in constant time. Every other request,
 *   including one with a wrong state, gets the same bare 404 and settles
 *   nothing, so a local process cannot end the login by guessing and a probe
 *   learns nothing about what is behind the port. The caller still validates
 *   the state itself (second line of defence).
 * - The first matching request is the only one ever processed: the listener
 *   closes as soon as it has answered, whatever else the query says.
 * - The answer is a fixed page. No query parameter (code, state, error, error
 *   description) is ever echoed, and the outcome is not revealed to the browser.
 * - The whole listener has a deadline; it never waits forever.
 *
 * Nothing here is logged and no parameter value leaves this module except in
 * the `callback` outcome handed to the login command.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";

export type CallbackOutcome =
  | { readonly kind: "callback"; readonly params: URLSearchParams }
  | { readonly kind: "timeout" }
  | { readonly kind: "closed" };

export type CallbackListenFailure = "port_in_use" | "listen_failed";

export class CallbackListenError extends Error {
  readonly reason: CallbackListenFailure;

  constructor(reason: CallbackListenFailure) {
    super(`mcp_login_${reason}`);
    this.name = "CallbackListenError";
    this.reason = reason;
  }
}

export interface CallbackServerOptions {
  /** `0` asks the operating system for a free port. */
  readonly port: number;
  readonly timeoutMs: number;
  /**
   * The `state` of the authorization request this login is waiting for, chosen
   * by the caller. Until it returns a non-empty string nothing can match.
   */
  readonly expectedState: () => string | undefined;
}

export interface CallbackServer {
  readonly port: number;
  /** `http://127.0.0.1:<port>/callback`, the redirect URI for this login. */
  readonly redirectUrl: string;
  /** Settles once, never rejects. */
  readonly outcome: Promise<CallbackOutcome>;
  close(): Promise<void>;
}

const callbackPath = "/callback";

const page = "<!doctype html><meta charset=\"utf-8\"><title>nexora</title><p>You can close this window and return to the terminal.</p>\n";

const securityHeaders = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  connection: "close",
} as const;

function isLoopbackAddress(address: string | undefined): boolean {
  return address !== undefined && (address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127."));
}

/** Constant-time equality; both sides are hashed so the lengths never differ. */
function sameState(expected: string | undefined, received: string | null): boolean {
  if (expected === undefined || expected.length === 0 || received === null || received.length === 0) return false;
  const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(expected), digest(received));
}

function notFound(response: ServerResponse): void {
  const body = "Not found\n";
  response.writeHead(404, { ...securityHeaders, "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(body) });
  response.end(body);
}

export async function startCallbackServer(options: CallbackServerOptions): Promise<CallbackServer> {
  let settle!: (outcome: CallbackOutcome) => void;
  let settled = false;
  const outcome = new Promise<CallbackOutcome>((resolve) => {
    settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
  });
  let expectedHost = "";
  let handled = false;

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      request.socket.destroy();
      return;
    }
    // Compare the raw target: parsing it with a base URL would let `//host/callback` change the host.
    const target = request.url ?? "";
    const queryStart = target.indexOf("?");
    const pathname = queryStart === -1 ? target : target.slice(0, queryStart);
    const params = new URLSearchParams(queryStart === -1 ? "" : target.slice(queryStart + 1));
    if (handled || request.method !== "GET" || request.headers.host !== expectedHost || pathname !== callbackPath
      || !sameState(options.expectedState(), params.get("state"))) {
      notFound(response);
      return;
    }
    handled = true;
    // Stop accepting new connections before answering: nothing else is processed.
    server.close();
    response.writeHead(200, { ...securityHeaders, "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(page) });
    response.end(page, () => server.closeAllConnections());
    settle({ kind: "callback", params });
  });
  // Bound the time a silent client can hold a socket open.
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(new CallbackListenError(error.code === "EADDRINUSE" ? "port_in_use" : "listen_failed"));
    });
    server.listen({ port: options.port, host: "127.0.0.1", exclusive: true }, () => resolve((server.address() as AddressInfo).port));
  });
  // A late socket error must not crash the CLI; the login's own deadline covers it.
  server.on("error", () => undefined);
  expectedHost = `127.0.0.1:${port}`;

  const timer = setTimeout(() => {
    settle({ kind: "timeout" });
    void closeServer();
  }, options.timeoutMs);

  let closing: Promise<void> | undefined;
  function closeServer(): Promise<void> {
    clearTimeout(timer);
    closing ??= new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    return closing;
  }

  return {
    port,
    redirectUrl: `http://127.0.0.1:${port}${callbackPath}`,
    outcome,
    async close() {
      settle({ kind: "closed" });
      await closeServer();
    },
  };
}
