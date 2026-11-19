import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

import { boundedFetch } from "../../adapters/mcp/bounded-fetch.js";
import { createSystemBrowserLauncher, type BrowserLauncher } from "../../adapters/mcp/oauth/browser-launcher.js";
import { CallbackListenError, startCallbackServer, type CallbackServer } from "../../adapters/mcp/oauth/login-callback-server.js";
import { NexoraOAuthProvider } from "../../adapters/mcp/oauth/nexora-oauth-provider.js";
import { McpOAuthError, McpOAuthStoreError } from "../../adapters/mcp/oauth/oauth-errors.js";
import { createMcpOAuthFetch } from "../../adapters/mcp/oauth/oauth-fetch.js";
import { deriveMcpOAuthKey, McpOAuthStore, type McpOAuthRecord } from "../../adapters/mcp/oauth/oauth-store.js";
import { isOAuthServer, type McpOAuthHttpServerConfig } from "../../adapters/mcp/oauth/oauth-transport.js";
import { McpConfigError, mcpLimits, type McpConfig } from "../../application/tools/mcp-config.js";
import { configFailureMessage, readCliConfiguration, type CliConfigurationOptions } from "../configuration.js";
import { CliInterruptCoordinator, type CliSignalSource } from "../interrupt-coordinator.js";
import { readMcpConfigDocument } from "../mcp-invocation.js";
import { formatCliError } from "../output.js";
import type { CommandIo } from "./shared.js";

/**
 * `nexora mcp login <server>` and `nexora mcp logout <server>`.
 *
 * Login is the Authorization Code flow with PKCE (MCP Authorization
 * 2025-11-25): discovery, registration, the authorization request and the code
 * exchange are the SDK's own, driven through `NexoraOAuthProvider` in
 * interactive mode. This command adds what the SDK leaves to the host: a
 * loopback listener for the redirect, showing/opening the URL, state
 * validation, cancellation and the exit codes.
 *
 * Exit codes: 0 success, 1 the login failed, 2 usage/configuration/consent,
 * 130 interrupted. stdout carries one secret-free JSON line on success and
 * nothing else; every failure is a fixed code on stderr. The single exception
 * to "no secrets on stderr" is the authorization URL itself, which the user
 * must be able to open and which carries this attempt's one-time `state`.
 */

/** How long the whole login may take, from the moment the listener is up. */
export const mcpLoginTimeoutMs = 300_000;

/** Internal seams for tests; there is no command line flag for any of them. */
export interface McpLoginOverrides {
  readonly timeoutMs?: number;
  readonly browser?: BrowserLauncher;
}

export interface McpAuthContext {
  readonly configuration?: CliConfigurationOptions;
  readonly signals?: CliSignalSource;
  readonly shutdownTimeoutMs?: number;
  readonly overrides?: McpLoginOverrides;
  readonly version: string;
}

const serverNamePattern = /^[a-z][a-z0-9_-]{0,31}$/;

interface ParsedArguments {
  readonly server: string;
  readonly configPath: string | null;
  readonly open: boolean;
  readonly callbackPort: number | null;
  readonly allowMcpNetwork: boolean;
}

/** One positional server name plus the flags `allowed` names, each at most once. */
function parseArguments(args: readonly string[], allowed: readonly string[]): ParsedArguments | undefined {
  let server: string | undefined;
  let configPath: string | null = null;
  // The browser opens by default; `--no-open` opts back into print-only.
  let open = true;
  let callbackPort: number | null = null;
  let allowMcpNetwork = false;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("-")) {
      if (server !== undefined) return undefined;
      server = arg;
      continue;
    }
    if (!allowed.includes(arg) || seen.has(arg)) return undefined;
    seen.add(arg);
    if (arg === "--config") {
      const value = args[++index];
      // A value that looks like a flag means the path was forgotten.
      if (!value || value.includes("\0") || value.startsWith("--")) return undefined;
      configPath = value;
    } else if (arg === "--callback-port") {
      const value = args[++index];
      if (value === undefined || !/^[1-9]\d{0,4}$/.test(value)) return undefined;
      const port = Number(value);
      if (port < mcpLimits.minCallbackPort || port > mcpLimits.maxCallbackPort) return undefined;
      callbackPort = port;
    } else if (arg === "--open") open = true;
    else if (arg === "--no-open") open = false;
    else if (arg === "--allow-mcp-network") allowMcpNetwork = true;
  }
  if (server === undefined || !serverNamePattern.test(server)) return undefined;
  return { server, configPath, open, callbackPort, allowMcpNetwork };
}

type Target =
  | { readonly ok: true; readonly server: McpOAuthHttpServerConfig; readonly allowMcpNetwork: boolean }
  | { readonly ok: false; readonly code: string };

/**
 * Finds the server in the explicit `--config` document, else in the layered
 * user configuration (the same rule the runtime uses: an explicit document
 * replaces the user layer, nothing is merged). Only an HTTP server with
 * `auth.type: "oauth"` can be logged in to or out of.
 */
function resolveTarget(parsed: ParsedArguments, context: McpAuthContext, needsConsent: boolean): Target {
  let layered: McpConfig | undefined;
  let allowMcpNetwork = parsed.allowMcpNetwork;
  // The user layer is read for the server list (no --config) and, for login, for
  // consent persisted there (`allowMcpNetwork`), exactly as for exec/tui/app-server.
  // An explicit document plus the flag needs neither, so a broken user config cannot block it.
  if (parsed.configPath === null || (needsConsent && !parsed.allowMcpNetwork)) {
    try {
      const configuration = readCliConfiguration([], "config", context.configuration);
      layered = configuration.config.mcp;
      allowMcpNetwork = parsed.allowMcpNetwork || configuration.allowMcpNetwork;
    } catch (error) {
      return { ok: false, code: configFailureMessage(error) };
    }
  }
  let config: McpConfig | undefined = layered;
  if (parsed.configPath !== null) {
    try {
      config = readMcpConfigDocument(parsed.configPath);
    } catch (error) {
      return { ok: false, code: error instanceof McpConfigError ? error.code : "mcp_config_unreadable" };
    }
  }
  const server = config?.servers.find((entry) => entry.name === parsed.server);
  if (server === undefined) return { ok: false, code: "mcp_server_not_found" };
  if (server.kind !== "http") return { ok: false, code: "mcp_server_not_http" };
  if (!isOAuthServer(server)) return { ok: false, code: "mcp_server_not_oauth" };
  return { ok: true, server, allowMcpNetwork };
}

function readSnapshot(store: McpOAuthStore, key: string): McpOAuthRecord | undefined {
  try {
    return store.read(key);
  } catch (error) {
    // A torn record is replaced by the login; anything else (an insecure file) is refused.
    if (error instanceof McpOAuthStoreError && error.code === "mcp_oauth_store_corrupt") return undefined;
    throw error;
  }
}

/** Puts the store back as it was before the attempt: a failed login must not change what is saved. */
async function restore(store: McpOAuthStore, key: string, snapshot: McpOAuthRecord | undefined): Promise<void> {
  try {
    if (snapshot === undefined) await store.delete(key);
    else await store.update(key, () => snapshot);
  } catch {
    // Best effort; the files themselves are always whole (atomic writes).
  }
}

function storeReason(error: unknown): string | undefined {
  if (error instanceof McpOAuthStoreError) return error.code;
  return error instanceof McpOAuthError && error.cause instanceof McpOAuthStoreError ? error.cause.code : undefined;
}

function fail(io: CommandIo, reason?: string): number {
  io.stderr.write(reason === undefined ? "mcp_oauth_failed\n" : `mcp_oauth_failed (${reason})\n`);
  return 1;
}

function usage(io: CommandIo, code: string): number {
  io.stderr.write(`${code}\n`);
  return 2;
}

function abortAware(base: FetchLike, signal: AbortSignal): FetchLike {
  return (input, init) => base(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
}

function storeFor(context: McpAuthContext): McpOAuthStore {
  const homeDirectory = context.configuration?.homeDirectory;
  return new McpOAuthStore(homeDirectory === undefined ? {} : { homeDirectory });
}

export async function runMcpLogin(args: readonly string[], io: CommandIo, context: McpAuthContext): Promise<number> {
  const parsed = parseArguments(args, ["--config", "--open", "--no-open", "--callback-port", "--allow-mcp-network"]);
  if (parsed === undefined) return usage(io, "mcp_login_invalid_arguments");
  const target = resolveTarget(parsed, context, true);
  if (!target.ok) return usage(io, target.code);
  // Consent also covers the authorization server's host. Nothing has been sent or bound so far.
  if (!target.allowMcpNetwork) return usage(io, "mcp_network_not_allowed");

  const { server } = target;
  const store = storeFor(context);
  const key = deriveMcpOAuthKey(server.name, server.url);
  let snapshot: McpOAuthRecord | undefined;
  try {
    snapshot = readSnapshot(store, key);
  } catch (error) {
    return fail(io, storeReason(error));
  }

  const lifecycle = new CliInterruptCoordinator(context.signals, io.stderr, context.shutdownTimeoutMs);
  const interrupted = new Promise<"interrupted">((resolve) => {
    if (lifecycle.signal.aborted) resolve("interrupted");
    else lifecycle.signal.addEventListener("abort", () => resolve("interrupted"), { once: true });
  });
  // A port from the command line wins over `auth.callbackPort`; without either the system picks one.
  const callbackPort = parsed.callbackPort ?? server.auth.callbackPort ?? 0;
  let listener: CallbackServer | undefined;
  let authorizationState: string | undefined;
  let succeeded = false;
  try {
    // The redirect URI has to be known before the client is registered, and the
    // registration must name exactly the URI the authorization request and the
    // code exchange use. So the port is fixed first and kept for the whole flow.
    try {
      // The listener only settles for the `state` of the authorization URL this
      // login printed; it is read from that URL, not from the provider, so the
      // listener and the provider's own check stay independent.
      listener = await startCallbackServer({
        port: callbackPort,
        timeoutMs: context.overrides?.timeoutMs ?? mcpLoginTimeoutMs,
        expectedState: () => authorizationState,
      });
    } catch (error) {
      return fail(io, error instanceof CallbackListenError ? `mcp_login_${error.reason}` : "mcp_login_listen_failed");
    }
    if (lifecycle.interrupted) return 130;

    const guarded = createMcpOAuthFetch({
      serverName: server.name,
      serverUrl: server.url,
      headers: server.headers,
      timeoutMs: server.timeoutMs,
      allowNetwork: true,
      base: abortAware(boundedFetch(server.timeoutMs), lifecycle.signal),
    });
    let authorizationShown = false;
    const browser = parsed.open ? context.overrides?.browser ?? createSystemBrowserLauncher() : undefined;
    const provider = new NexoraOAuthProvider({
      store,
      serverKey: key,
      serverName: server.name,
      serverUrl: server.url,
      redirectUrl: listener.redirectUrl,
      ...(server.auth.clientId === undefined ? {} : { clientId: server.auth.clientId }),
      ...(server.auth.scope === undefined ? {} : { scope: server.auth.scope }),
      interactive: true,
      fetch: guarded.fetch,
      onAuthorizationUrl: async (url) => {
        authorizationShown = true;
        authorizationState = url.searchParams.get("state") ?? undefined;
        io.stderr.write(`Open this URL in a browser to authorize ${server.name}:\n${url.href}\n`);
        try {
          await browser?.(url.href);
        } catch {
          // Not fatal: the URL above is the fallback.
        }
      },
    });
    const transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { redirect: "error" },
      redirectPolicy: "same-origin",
      fetch: guarded.fetch,
      authProvider: provider,
    });
    const client = new Client({ name: "nexora", version: context.version }, { capabilities: {} });

    // Connecting sends the unauthenticated probe; the 401 makes the SDK discover,
    // register and call `onAuthorizationUrl`, then reject with UnauthorizedError.
    let connectError: unknown;
    try {
      await client.connect(transport, { signal: lifecycle.signal, timeout: server.timeoutMs });
    } catch (error) {
      connectError = error;
    } finally {
      await client.close().catch(() => undefined);
    }
    if (lifecycle.interrupted) return 130;
    if (connectError === undefined) return fail(io, "mcp_login_not_required");
    if (!authorizationShown || !(connectError instanceof UnauthorizedError)) {
      // Discovery or registration was refused, or the server could not be reached.
      io.stderr.write(`${connectError instanceof McpOAuthError ? formatCliError(connectError) : "mcp_oauth_failed"}\n`);
      return 1;
    }

    const result = await Promise.race([listener.outcome, interrupted]);
    if (result === "interrupted" || lifecycle.interrupted) return 130;
    if (result.kind === "timeout") return fail(io, "mcp_login_timeout");
    if (result.kind === "closed") return fail(io);

    let code: string;
    try {
      code = provider.consumeAuthorizationResponse(result.params);
    } catch {
      // The server's `error_description` is never read; only the fixed `access_denied` is told apart.
      return fail(io, result.params.get("error") === "access_denied" ? "mcp_login_denied" : undefined);
    }
    try {
      await transport.finishAuth(code);
    } catch (error) {
      return lifecycle.interrupted ? 130 : fail(io, storeReason(error));
    }
    if (lifecycle.interrupted) return 130;

    const tokens = store.read(key)?.tokens;
    if (tokens === undefined || store.loginState(key) !== "authenticated") return fail(io);
    succeeded = true;
    io.stdout.write(`${JSON.stringify({
      protocol: "nexora.public.draft",
      version: 0,
      type: "mcp_login",
      server: server.name,
      authStatus: "authenticated",
      hasScope: tokens.scope !== undefined && tokens.scope.length > 0,
      ...(tokens.expiresAt === undefined ? {} : { expiresAt: new Date(tokens.expiresAt).toISOString() }),
    })}\n`);
    return 0;
  } catch (error) {
    return lifecycle.interrupted ? 130 : fail(io, storeReason(error));
  } finally {
    await listener?.close();
    if (!succeeded) await restore(store, key, snapshot);
    lifecycle.dispose();
  }
}

/**
 * Removes the saved credentials of one server. Local only: no request is made
 * and nothing is revoked at the authorization server (RFC 7009 revocation is
 * not implemented), so a token that was copied elsewhere stays valid until it
 * expires.
 */
export async function runMcpLogout(args: readonly string[], io: CommandIo, context: McpAuthContext): Promise<number> {
  const parsed = parseArguments(args, ["--config"]);
  if (parsed === undefined) return usage(io, "mcp_logout_invalid_arguments");
  const target = resolveTarget(parsed, context, false);
  if (!target.ok) return usage(io, target.code);
  let removed: boolean;
  try {
    removed = await storeFor(context).delete(deriveMcpOAuthKey(target.server.name, target.server.url));
  } catch (error) {
    return fail(io, storeReason(error));
  }
  io.stdout.write(`${JSON.stringify({
    protocol: "nexora.public.draft",
    version: 0,
    type: "mcp_logout",
    server: target.server.name,
    authStatus: "needs-login",
    removedLocalCredentials: removed,
    remoteRevocation: false,
    note: "Only local credentials were cleared; no token was revoked at the authorization server.",
  })}\n`);
  return 0;
}
