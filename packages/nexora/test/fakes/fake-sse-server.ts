import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeSseScenario {
  readonly status?: number;
  /** Defaults to `text/event-stream; charset=utf-8`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Raw chunks written in order; each one is flushed separately. */
  readonly chunks?: readonly (string | Uint8Array)[];
  readonly delayBetweenMs?: number;
  /** Keep the socket open after the last chunk, for idle-timeout tests. */
  readonly holdOpenMs?: number;
  /** Skip the SSE content type to exercise the content-type guard. */
  readonly omitContentType?: boolean;
}

export interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

export interface FakeSseServer {
  /** `http://127.0.0.1:<port>/v1`, so the transport appends `/responses`. */
  readonly baseUrl: string;
  readonly requests: CapturedRequest[];
  close(): Promise<void>;
}

/**
 * A loopback SSE server for transport contract tests.
 *
 * Scenarios are consumed in order so an unexpected extra request fails loudly
 * instead of hanging, and every socket-level error is swallowed because the
 * tests deliberately destroy connections.
 */
export async function startFakeSseServer(
  scenarios: readonly FakeSseScenario[],
): Promise<FakeSseServer> {
  const queue = [...scenarios];
  const requests: CapturedRequest[] = [];
  const server: Server = createServer((request, response) => {
    void handle(request, response);
  });
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    request.on("error", () => {});
    response.on("error", () => {});
    const body = await readBody(request);
    requests.push({
      method: request.method ?? "",
      url: request.url ?? "",
      headers: request.headers,
      body,
    });
    const scenario = queue.shift();
    if (scenario === undefined) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end('{"error":{"code":"unexpected_request"}}');
      return;
    }
    const headers: Record<string, string> = {
      "x-request-id": "req-default",
      ...(scenario.omitContentType ? {} : { "content-type": "text/event-stream; charset=utf-8" }),
      ...scenario.headers,
    };
    response.writeHead(scenario.status ?? 200, headers);
    for (const chunk of scenario.chunks ?? []) {
      response.write(chunk);
      if ((scenario.delayBetweenMs ?? 0) > 0) {
        await delay(scenario.delayBetweenMs!);
      }
    }
    if ((scenario.holdOpenMs ?? 0) > 0) {
      await delay(scenario.holdOpenMs!);
    }
    response.end();
  }

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
