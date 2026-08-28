import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface SseScenario {
  delayBeforeResponseMs?: number;
  events?: readonly unknown[];
  requestId?: string;
  status?: number;
}

export interface CapturedRequest {
  authorization: string | undefined;
  body: Record<string, unknown>;
  method: string | undefined;
  url: string | undefined;
}

export async function startFakeSseServer(scenarios: readonly SseScenario[]) {
  const pending = [...scenarios];
  const requests: CapturedRequest[] = [];
  const activeHandlers = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const handler = handleRequest(request, response, pending, requests).finally(() => {
      activeHandlers.delete(handler);
    });
    activeHandlers.add(handler);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("Fake SSE server did not bind a TCP port");
  }

  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await Promise.allSettled([...activeHandlers]);
    },
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pending: SseScenario[],
  requests: CapturedRequest[],
): Promise<void> {
  const scenario = pending.shift();
  if (!scenario) {
    response.writeHead(500).end("No fake scenario queued");
    return;
  }
  requests.push(await captureRequest(request));
  if (scenario.delayBeforeResponseMs) {
    const disconnected = await waitForDelayOrDisconnect(response, scenario.delayBeforeResponseMs);
    if (disconnected) {
      return;
    }
  }
  writeScenario(response, scenario);
}

async function captureRequest(request: IncomingMessage): Promise<CapturedRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return {
    authorization: request.headers.authorization,
    body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
    method: request.method,
    url: request.url,
  };
}

function waitForDelayOrDisconnect(response: ServerResponse, milliseconds: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      response.off("close", onClose);
      resolve(false);
    }, milliseconds);
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    response.once("close", onClose);
  });
}

function writeScenario(response: ServerResponse, scenario: SseScenario): void {
  if (scenario.status && scenario.status !== 200) {
    response.writeHead(scenario.status, {
      "content-type": "application/json",
      "x-request-id": scenario.requestId ?? "req-error",
    });
    response.end(JSON.stringify({ error: { message: `fixture ${scenario.status}`, type: "fixture_error" } }));
    return;
  }

  response.writeHead(200, {
    "cache-control": "no-cache",
    connection: "keep-alive",
    "content-type": "text/event-stream",
    "x-request-id": scenario.requestId ?? "req-fixture",
  });
  for (const event of scenario.events ?? []) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}
