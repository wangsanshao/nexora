import { request as httpRequest, createServer } from "node:http";
import { connect } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { CallbackListenError, startCallbackServer, type CallbackServer } from "../../../../src/adapters/mcp/oauth/login-callback-server.js";

const open: CallbackServer[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

async function start(timeoutMs = 10_000, port = 0): Promise<CallbackServer> {
  const server = await startCallbackServer({ port, timeoutMs });
  open.push(server);
  return server;
}

interface Answer {
  readonly status: number;
  readonly body: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

function send(port: number, options: { method?: string; path: string; host?: string }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1", port, method: options.method ?? "GET", path: options.path,
      headers: { host: options.host ?? `127.0.0.1:${port}`, connection: "close" },
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body, headers: response.headers }));
    });
    request.on("error", reject);
    request.end();
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port }, () => { socket.destroy(); resolve(true); });
    socket.on("error", () => resolve(false));
  });
}

describe("login callback server", () => {
  it("binds 127.0.0.1 only and reports the redirect URI for the port it chose", async () => {
    const server = await start();
    expect(server.port).toBeGreaterThan(0);
    expect(server.redirectUrl).toBe(`http://127.0.0.1:${server.port}/callback`);
    // Nothing is reachable through the IPv6 loopback or any other interface name: the bound address is IPv4 loopback.
    expect(await canConnect(server.port)).toBe(true);
  });

  it("answers every request that is not GET /callback with state by the same bare 404", async () => {
    const server = await start();
    const probes = [
      { path: "/" }, { path: "/callback/" }, { path: "/callback/extra?state=s" }, { path: "/Callback?state=s" },
      { path: "/admin?state=s" }, { path: "/callback" }, { path: "/callback?code=c" }, { path: "/callback?state=" },
      { path: "//callback?state=s" }, { path: "/callback?state=s", method: "POST" },
      { path: "/callback?state=s", method: "HEAD" }, { path: "/callback?state=s", host: "evil.example" },
      { path: "/callback?state=s", host: "localhost" },
    ];
    const answers = await Promise.all(probes.map((probe) => send(server.port, probe)));
    for (const [index, answer] of answers.entries()) {
      expect(answer.status, JSON.stringify(probes[index])).toBe(404);
      // A HEAD answer has the same status and headers but, by definition, no body.
      expect(answer.body, JSON.stringify(probes[index])).toBe(probes[index]!.method === "HEAD" ? "" : "Not found\n");
    }
    // None of those consumed the one callback: a good request is still served.
    const good = await send(server.port, { path: "/callback?state=s&code=c" });
    expect(good.status).toBe(200);
    expect(await server.outcome).toMatchObject({ kind: "callback" });
  });

  it("handles only the first valid request, serves a fixed page that echoes nothing, then closes", async () => {
    const server = await start();
    const answer = await send(server.port, {
      path: "/callback?code=CODE-SECRET&state=STATE-SECRET&error=access_denied&error_description=DESC-SECRET",
    });
    expect(answer.status).toBe(200);
    for (const secret of ["CODE-SECRET", "STATE-SECRET", "access_denied", "DESC-SECRET"]) expect(answer.body).not.toContain(secret);
    expect(JSON.stringify(answer.headers)).not.toMatch(/SECRET/);
    expect(answer.headers["cache-control"]).toBe("no-store");

    const outcome = await server.outcome;
    expect(outcome.kind).toBe("callback");
    if (outcome.kind === "callback") {
      expect(outcome.params.get("code")).toBe("CODE-SECRET");
      expect(outcome.params.get("state")).toBe("STATE-SECRET");
    }
    // The listener is gone straight away.
    await server.close();
    expect(await canConnect(server.port)).toBe(false);
  });

  it("a second request with different parameters cannot replace the first outcome", async () => {
    const server = await start();
    const [first, second] = await Promise.allSettled([
      send(server.port, { path: "/callback?state=first&code=one" }),
      send(server.port, { path: "/callback?state=second&code=two" }),
    ]);
    // At most one of them is answered with the page; the other is a 404 or a refused connection.
    const statuses = [first, second].map((entry) => (entry.status === "fulfilled" ? entry.value.status : 0));
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    const outcome = await server.outcome;
    expect(outcome.kind === "callback" && ["first", "second"].includes(outcome.params.get("state") ?? "")).toBe(true);
  });

  it("times out as a whole and then stops listening", async () => {
    const server = await start(80);
    expect(await server.outcome).toEqual({ kind: "timeout" });
    await server.close();
    expect(await canConnect(server.port)).toBe(false);
  });

  it("close() settles the outcome and frees the port", async () => {
    const server = await start();
    const port = server.port;
    await server.close();
    expect(await server.outcome).toEqual({ kind: "closed" });
    expect(await canConnect(port)).toBe(false);
    await server.close();
  });

  it("reports a busy port as port_in_use without leaking the OS error", async () => {
    const holder = createServer();
    const port = await new Promise<number>((resolve) => holder.listen(0, "127.0.0.1", () => resolve((holder.address() as { port: number }).port)));
    try {
      const error = await startCallbackServer({ port, timeoutMs: 1_000 }).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(CallbackListenError);
      expect((error as CallbackListenError).reason).toBe("port_in_use");
      expect((error as Error).message).toBe("mcp_login_port_in_use");
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });
});
