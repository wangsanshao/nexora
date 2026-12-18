import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli, type CliRunOptions } from "../../src/cli/run-cli.js";
import { OutputSink } from "../app-server/harness.js";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-otel-"));
  chmodSync(directory, 0o700);
  roots.push(directory);
  return directory;
}

interface Captured {
  readonly url: string;
  readonly body: string;
}

async function collector(): Promise<{ url: string; requests: Captured[] }> {
  const requests: Captured[] = [];
  const server = createServer((request: IncomingMessage, result: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({ url: request.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      result.writeHead(200, { "content-type": "application/json" });
      result.end("{}");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

function options(environment: Readonly<Record<string, string | undefined>>): CliRunOptions {
  return {
    configuration: { homeDirectory: root(), environment },
    projection: { enabled: false },
  };
}

function spans(requests: readonly Captured[]): Array<Record<string, unknown>> {
  const trace = requests.find((request) => request.url === "/v1/traces");
  if (trace === undefined) return [];
  const payload = JSON.parse(trace.body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }> };
  return payload.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
}

function metricNames(requests: readonly Captured[]): string[] {
  const metrics = requests.find((request) => request.url === "/v1/metrics");
  if (metrics === undefined) return [];
  const payload = JSON.parse(metrics.body) as { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Array<{ name: string }> }> }> };
  return payload.resourceMetrics.flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics.map((metric) => metric.name)));
}

describe("otel export", () => {
  it("exports nothing when no endpoint is configured", async () => {
    const target = await collector();
    const stdout = new OutputSink();
    const stderr = new OutputSink();
    expect(await runCli(["exec", "--fake", "hello"], { stdout, stderr }, "test", options({}))).toBe(0);
    expect(target.requests).toEqual([]);
  });

  it("exports turn and model spans and metrics without identifiers or content", async () => {
    const target = await collector();
    const stdout = new OutputSink();
    const stderr = new OutputSink();

    expect(await runCli(["exec", "--fake", "export this"], { stdout, stderr }, "test", options({
      NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT: target.url,
      NEXORA_OTEL_SERVICE_NAME: "nexora-test",
    }))).toBe(0);

    const exported = spans(target.requests);
    const turn = exported.find((span) => span["name"] === "nexora.turn");
    expect(turn).toMatchObject({ kind: 1, status: { code: 1 }, attributes: expect.arrayContaining([{ key: "provider", value: { stringValue: "scripted" } }]) });
    const modelRequests = exported.filter((span) => span["name"] === "nexora.model.request");
    expect(modelRequests.length).toBeGreaterThan(0);
    expect(exported.some((span) => span["name"] === "nexora.tool.execute")).toBe(true);
    for (const child of [...modelRequests, ...exported.filter((span) => span["name"] === "nexora.tool.execute")]) {
      expect(child).toMatchObject({ status: { code: 1 }, traceId: turn?.["traceId"] });
      expect(child["parentSpanId"]).toBe(turn?.["spanId"]);
    }
    expect(metricNames(target.requests)).toEqual(expect.arrayContaining(["nexora.turn.duration", "nexora.model.request.duration"]));

    const payload = target.requests.map((request) => request.body).join("\n");
    expect(payload).not.toContain("export this");
    expect(payload).not.toContain("thread-");
    expect(payload).not.toContain("turn-");
    expect(payload).toContain("nexora-test");
    expect(stdout.lines.join("")).not.toContain("otlp");
  }, 60_000);

  // On Windows every `exec --fake` pays for the directory-durability helper and
  // the state-directory ACL hardening (spawning the compiled C# executable plus
  // icacls/PowerShell per fresh path). The missing-collector branch also asserts
  // the whole invocation returns within 5s, which the platform cost alone
  // exceeds. Both behaviours this test pins (an invalid endpoint disables
  // export, and a closed collector resolves within the hard deadline) are
  // already covered platform-independently by the otlp-http-exporter unit tests
  // (`disables itself for an invalid endpoint`, `resolves when the collector is
  // unreachable`), so this CLI-level case is skipped on Windows rather than
  // relaxing its timing contract.
  it.skipIf(process.platform === "win32")("ignores an invalid endpoint and a missing collector", async () => {
    const invalid = new OutputSink();
    expect(await runCli(["exec", "--fake", "hello"], { stdout: invalid, stderr: new OutputSink() }, "test", options({
      NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT: "not a url",
    }))).toBe(0);

    const target = await collector();
    const closed = target.url;
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    const started = Date.now();
    expect(await runCli(["exec", "--fake", "hello"], { stdout: new OutputSink(), stderr: new OutputSink() }, "test", options({
      NEXORA_OTEL_EXPORTER_OTLP_ENDPOINT: closed,
    }))).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);
});
