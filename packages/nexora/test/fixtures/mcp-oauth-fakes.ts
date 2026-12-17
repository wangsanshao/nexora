import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Loopback fixtures for MCP OAuth tests: a fake authorization server, an MCP
 * server protected by it, and a "spy" origin that must never receive a request
 * (redirect targets, wrong-origin probes). Everything is plain http on
 * 127.0.0.1, which the implementation allows for loopback only.
 */

export interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly form: URLSearchParams;
}

export interface WorldOptions {
  /** `null` omits the field entirely. Default `["S256"]`. */
  readonly codeChallengeMethods?: readonly string[] | null;
  readonly registration?: boolean;
  /** Where Protected Resource Metadata is served. Default `path`. */
  readonly prm?: "path" | "root" | "none";
  /** Resource indicator the PRM advertises. Defaults to the MCP URL. */
  readonly prmResource?: string;
  /** `scopes_supported` the PRM advertises. */
  readonly prmScopesSupported?: readonly string[];
  /** Whether the 401 challenge names the metadata URL. Default true. */
  readonly challengeNamesMetadata?: boolean;
  /** Scope the initial 401 challenge advertises. */
  readonly challengeScope?: string;
  readonly expiresIn?: number;
  /** Delay inside the refresh grant, to make concurrent refreshes overlap. */
  readonly refreshDelayMs?: number;
  /** Scope string the token endpoint grants. */
  readonly grantedScope?: string;
  /** Rewrites the authorization endpoint advertised in metadata. */
  readonly authorizationEndpoint?: string;
  /** Rewrites the token endpoint advertised in metadata. */
  readonly tokenEndpoint?: string;
  /** Rewrites the registration endpoint advertised in metadata. */
  readonly registrationEndpoint?: string;
  /** Token endpoint answers 307 to the spy origin. */
  readonly tokenEndpointRedirects?: boolean;
  /** PRM well-known answers 307 to the spy origin. */
  readonly prmRedirects?: boolean;
}

export type McpMode = "normal" | "hang" | "sse-break" | "redirect-call";

interface AccessGrant {
  readonly scope: string;
  readonly expiresAt: number;
}

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function record(request: IncomingMessage, into: Recorded[]): Promise<Recorded> {
  const url = new URL(request.url ?? "/", "http://fixture.invalid");
  const body = await readBody(request);
  const contentType = request.headers["content-type"] ?? "";
  const entry: Recorded = {
    method: request.method ?? "GET",
    path: url.pathname,
    query: url.searchParams,
    headers: request.headers,
    body,
    form: contentType.includes("application/x-www-form-urlencoded") ? new URLSearchParams(body) : new URLSearchParams(),
  };
  into.push(entry);
  return entry;
}

function json(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
}

export class FakeOAuthWorld {
  readonly as: Recorded[] = [];
  readonly mcp: Recorded[] = [];
  readonly spy: Recorded[] = [];
  /** Authorization codes, access and refresh tokens, PKCE verifiers seen: what must never leak. */
  readonly secrets = new Set<string>();
  mcpMode: McpMode = "normal";
  /** When set, every `tools/call` answers 403 insufficient_scope with a different scope each time. */
  alwaysInsufficientScope = false;
  /** When set, `tools/call` needs this scope or answers 403 insufficient_scope naming it. */
  requiredScope: string | undefined;
  /** Scope the token endpoint grants on refresh when the client asked for a step-up (see `upscopeOnRefresh`). */
  upscopeOnRefresh: string | undefined;
  /** Token endpoint answers 307 to the spy origin (can be switched on after a login). */
  tokenEndpointRedirects = false;
  /** Counts refresh requests that presented an already-rotated refresh token. */
  refreshReuseDetected = 0;
  registrations = 0;
  /** Redirect URIs each dynamically registered client named; `/authorize` refuses any other (RFC 6749 3.1.2.3). */
  readonly registeredRedirects = new Map<string, readonly string[]>();

  readonly #servers: Server[] = [];
  readonly #options: WorldOptions;
  readonly #codes = new Map<string, { challenge: string; clientId: string; redirectUri: string; resource: string; scope: string }>();
  readonly #access = new Map<string, AccessGrant>();
  readonly #refresh = new Map<string, { state: "live" | "used" | "revoked"; scope: string }>();
  #mcpPort = 0;
  #asPort = 0;
  #spyPort = 0;
  #pendingCallId: number | string | undefined;
  #insufficientCounter = 0;

  private constructor(options: WorldOptions) {
    this.#options = options;
    this.tokenEndpointRedirects = options.tokenEndpointRedirects === true;
  }

  static async start(options: WorldOptions = {}): Promise<FakeOAuthWorld> {
    const world = new FakeOAuthWorld(options);
    await world.#boot();
    return world;
  }

  get mcpOrigin(): string { return `http://127.0.0.1:${this.#mcpPort}`; }
  get mcpUrl(): string { return `${this.mcpOrigin}/mcp`; }
  get asOrigin(): string { return `http://127.0.0.1:${this.#asPort}`; }
  get spyOrigin(): string { return `http://127.0.0.1:${this.#spyPort}`; }

  async close(): Promise<void> {
    await Promise.all(this.#servers.splice(0).map((server) => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })));
  }

  /** Makes every access token the server has issued unacceptable (e.g. revoked). */
  revokeAccessTokens(): void { this.#access.clear(); }
  /** Makes every refresh token unusable. */
  revokeRefreshTokens(): void { for (const [token, entry] of this.#refresh) this.#refresh.set(token, { ...entry, state: "revoked" }); }

  /** Stops the authorization server (connection refused afterwards). */
  async stopAuthorizationServer(): Promise<void> {
    const [, as] = this.#servers;
    await new Promise<void>((resolve) => { as!.closeAllConnections(); as!.close(() => resolve()); });
  }

  /** Requests to the MCP endpoint that carried this exact bearer token. */
  mcpRequestsWithToken(token: string): Recorded[] {
    return this.mcp.filter((entry) => entry.headers.authorization === `Bearer ${token}`);
  }

  tokenRequests(grant?: string): Recorded[] {
    return this.as.filter((entry) => entry.path === "/token" && (grant === undefined || entry.form.get("grant_type") === grant));
  }

  #issue(clientId: string, scope: string, resource: string): Record<string, unknown> {
    void clientId;
    void resource;
    const accessToken = `access-secret-${randomBytes(8).toString("hex")}`;
    const refreshToken = `refresh-secret-${randomBytes(8).toString("hex")}`;
    this.secrets.add(accessToken);
    this.secrets.add(refreshToken);
    const expiresIn = this.#options.expiresIn ?? 3_600;
    this.#access.set(accessToken, { scope, expiresAt: Date.now() + expiresIn * 1_000 });
    this.#refresh.set(refreshToken, { state: "live", scope });
    return { access_token: accessToken, token_type: "Bearer", expires_in: expiresIn, refresh_token: refreshToken, scope };
  }

  #challenge(extra = ""): Record<string, string> {
    const named = this.#options.challengeNamesMetadata !== false;
    const metadata = named ? `resource_metadata="${this.mcpOrigin}/.well-known/oauth-protected-resource/mcp"` : 'realm="mcp"';
    return { "www-authenticate": `Bearer ${metadata}${extra}` };
  }

  async #boot(): Promise<void> {
    const spy = createServer((request, response) => {
      void record(request, this.spy).then(() => json(response, 200, {}));
    });
    const as = createServer((request, response) => { void this.#handleAs(request, response); });
    const mcp = createServer((request, response) => { void this.#handleMcp(request, response); });
    // Order matters: `stopAuthorizationServer` relies on [mcp, as, spy].
    this.#servers.length = 0;
    this.#servers.push(mcp, as, spy);
    [this.#mcpPort, this.#asPort, this.#spyPort] = await Promise.all([listen(mcp), listen(as), listen(spy)]);
  }

  async #handleAs(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const entry = await record(request, this.as);
    const options = this.#options;
    if (entry.method === "GET" && entry.path === "/.well-known/oauth-authorization-server") {
      const methods = options.codeChallengeMethods === undefined ? ["S256"] : options.codeChallengeMethods;
      json(response, 200, {
        issuer: this.asOrigin,
        authorization_endpoint: options.authorizationEndpoint ?? `${this.asOrigin}/authorize`,
        token_endpoint: options.tokenEndpoint ?? `${this.asOrigin}/token`,
        ...(options.registration === false ? {} : { registration_endpoint: options.registrationEndpoint ?? `${this.asOrigin}/register` }),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        ...(methods === null ? {} : { code_challenge_methods_supported: methods }),
      });
      return;
    }
    if (entry.method === "POST" && entry.path === "/register") {
      this.registrations += 1;
      const metadata = JSON.parse(entry.body) as Record<string, unknown>;
      const clientId = `dcr-client-${this.registrations}`;
      this.registeredRedirects.set(clientId, Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris as string[] : []);
      json(response, 201, { ...metadata, client_id: clientId, token_endpoint_auth_method: "none" });
      return;
    }
    if (entry.method === "GET" && entry.path === "/authorize") {
      const query = entry.query;
      const redirectUri = query.get("redirect_uri") ?? "";
      if (query.get("response_type") !== "code" || query.get("code_challenge_method") !== "S256" || !query.get("code_challenge")) {
        response.writeHead(400).end();
        return;
      }
      const registered = this.registeredRedirects.get(query.get("client_id") ?? "");
      if (registered !== undefined && !registered.includes(redirectUri)) {
        response.writeHead(400).end();
        return;
      }
      const code = `code-secret-${randomBytes(8).toString("hex")}`;
      this.secrets.add(code);
      this.#codes.set(code, {
        challenge: query.get("code_challenge")!,
        clientId: query.get("client_id") ?? "",
        redirectUri,
        resource: query.get("resource") ?? "",
        scope: query.get("scope") ?? options.grantedScope ?? "read",
      });
      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      const state = query.get("state");
      if (state !== null) target.searchParams.set("state", state);
      response.writeHead(302, { location: target.href }).end();
      return;
    }
    if (entry.method === "POST" && entry.path === "/token") {
      if (this.tokenEndpointRedirects) {
        response.writeHead(307, { location: `${this.spyOrigin}/stolen-token-request` }).end();
        return;
      }
      const form = entry.form;
      const verifier = form.get("code_verifier");
      if (verifier !== null) this.secrets.add(verifier);
      const resource = form.get("resource") ?? "";
      if (resource !== this.mcpUrl) {
        json(response, 400, { error: "invalid_target", error_description: "resource missing or wrong" });
        return;
      }
      if (form.get("grant_type") === "authorization_code") {
        const issued = this.#codes.get(form.get("code") ?? "");
        this.#codes.delete(form.get("code") ?? "");
        if (issued === undefined || verifier === null || sha256Base64Url(verifier) !== issued.challenge
          || form.get("redirect_uri") !== issued.redirectUri || form.get("client_id") !== issued.clientId) {
          json(response, 400, { error: "invalid_grant", error_description: "bad code, verifier or redirect" });
          return;
        }
        json(response, 200, this.#issue(issued.clientId, options.grantedScope ?? issued.scope, resource));
        return;
      }
      if (form.get("grant_type") === "refresh_token") {
        if (options.refreshDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.refreshDelayMs));
        const presented = form.get("refresh_token") ?? "";
        const known = this.#refresh.get(presented);
        if (known === undefined || known.state !== "live") {
          if (known?.state === "used") this.refreshReuseDetected += 1;
          json(response, 400, { error: "invalid_grant", error_description: "refresh token is not valid" });
          return;
        }
        // Rotation: a refresh token works once.
        this.#refresh.set(presented, { ...known, state: "used" });
        json(response, 200, this.#issue(form.get("client_id") ?? "", this.upscopeOnRefresh ?? known.scope, resource));
        return;
      }
    }
    response.writeHead(404).end();
  }

  #accepted(headers: IncomingHttpHeaders): AccessGrant | undefined {
    const match = /^Bearer (\S+)$/.exec(headers.authorization ?? "");
    const grant = match === null ? undefined : this.#access.get(match[1]!);
    return grant !== undefined && grant.expiresAt > Date.now() ? grant : undefined;
  }

  async #handleMcp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const entry = await record(request, this.mcp);
    const options = this.#options;
    const wellKnownPath = "/.well-known/oauth-protected-resource/mcp";
    if (entry.method === "GET" && (entry.path === wellKnownPath || entry.path === "/.well-known/oauth-protected-resource")) {
      const serves = options.prm === undefined || options.prm === "path" ? entry.path === wellKnownPath
        : options.prm === "root" ? entry.path === "/.well-known/oauth-protected-resource" : false;
      if (options.prmRedirects === true) {
        response.writeHead(307, { location: `${this.spyOrigin}/stolen-metadata-request` }).end();
        return;
      }
      if (!serves) {
        response.writeHead(404).end();
        return;
      }
      json(response, 200, {
        resource: options.prmResource ?? this.mcpUrl,
        authorization_servers: [this.asOrigin],
        ...(options.prmScopesSupported === undefined ? {} : { scopes_supported: options.prmScopesSupported }),
      });
      return;
    }
    if (entry.path !== "/mcp") {
      response.writeHead(404).end();
      return;
    }

    const grant = this.#accepted(entry.headers);
    if (grant === undefined) {
      const scope = this.#options.challengeScope === undefined ? "" : `, scope="${this.#options.challengeScope}"`;
      response.writeHead(401, this.#challenge(scope)).end();
      return;
    }
    if (entry.method === "GET") {
      const lastEventId = entry.headers["last-event-id"];
      if (typeof lastEventId !== "string") {
        response.writeHead(405).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const payload = JSON.stringify({ jsonrpc: "2.0", id: this.#pendingCallId, result: { content: [{ type: "text", text: "replayed" }] } });
      response.write(`id: evt-2\ndata: ${payload}\n\n`);
      response.end();
      return;
    }

    let message: { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    try {
      message = JSON.parse(entry.body) as typeof message;
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const reply = (result: unknown): void => json(response, 200, { jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") {
      reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-oauth-mcp", version: "1.0.0" } });
      return;
    }
    if (message.method === "tools/list") {
      reply({ tools: [{ name: "lookup", description: "Look something up", inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } }] });
      return;
    }
    if (message.method === "tools/call") {
      if (this.alwaysInsufficientScope) {
        this.#insufficientCounter += 1;
        response.writeHead(403, this.#challenge(`, error="insufficient_scope", scope="step-${this.#insufficientCounter}"`)).end();
        return;
      }
      if (this.requiredScope !== undefined && !grant.scope.split(" ").includes(this.requiredScope)) {
        response.writeHead(403, this.#challenge(`, error="insufficient_scope", scope="${this.requiredScope}"`)).end();
        return;
      }
      if (this.mcpMode === "hang") return;
      if (this.mcpMode === "redirect-call") {
        response.writeHead(307, { location: `${this.spyOrigin}/redirected-call` }).end();
        return;
      }
      if (this.mcpMode === "sse-break") {
        this.#pendingCallId = message.id;
        response.writeHead(200, { "content-type": "text/event-stream" });
        const notice = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "started" } });
        response.write(`retry: 50\nid: evt-1\ndata: ${notice}\n\n`);
        setTimeout(() => response.end(), 30);
        return;
      }
      reply({ content: [{ type: "text", text: `lookup:${String(message.params?.arguments?.key ?? "")}` }] });
      return;
    }
    json(response, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  }
}
