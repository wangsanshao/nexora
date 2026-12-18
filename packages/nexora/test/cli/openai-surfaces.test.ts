import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenAiResponsesSdkClient } from "../../src/adapters/model/openai-responses-sdk-client.js";
import { SegmentedThreadJournal } from "../../src/adapters/persistence/segmented-thread-journal.js";
import { AgentClient } from "../../src/application/client/agent-client.js";
import { createProviderRuntime } from "../../src/cli/provider-runtime.js";
import { readCliConfiguration } from "../../src/cli/configuration.js";
import { runCli, type CliRunOptions } from "../../src/cli/run-cli.js";
import { createScriptedChatProvider } from "../../src/cli/scripted-chat-provider.js";
import { threadId } from "../../src/domain/model.js";
import { replayThread } from "../../src/domain/reducer.js";
import type { CredentialProvider } from "../../src/ports/credential-provider.js";
import { TuiSession } from "../../src/tui/session.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { OutputSink, request, waitFor } from "../app-server/harness.js";
import { startFakeSseServer, type FakeSseScenario, type FakeSseServer } from "../fakes/fake-sse-server.js";

const model = "dummy-surface-fixture";
const secret = "sk-dummy-openai-surfaces-never-live";
const roots: string[] = [];
const servers: FakeSseServer[] = [];
const exactUsage = {
  inputTokens: 40, outputTokens: 10, totalTokens: 50,
  cachedInputTokens: 8, reasoningOutputTokens: 2, serviceTier: "default",
};

// CLI storage deliberately has no fake ACL/durability seam on Windows.
const posixIt = it.runIf(process.platform !== "win32");

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-openai-surfaces-"));
  roots.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  const state = path.join(root, "state");
  const configuration = { homeDirectory: home, environment: { OPENAI_API_KEY: secret } };
  const signals = new EventEmitter();
  const options: CliRunOptions = { configuration, signals, projection: { enabled: false } };
  const args = ["--workspace", workspace, "--state-dir", state, "--provider", "openai", "--model", model, "--allow-model-network"];
  const stdout = new OutputSink();
  const stderr = new OutputSink();
  return { home, workspace, state, args, configuration, options, signals, stdout, stderr };
}

function sse(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function answerScenario(id: string, text: string, delayBetweenMs = 0): FakeSseScenario {
  return {
    headers: { "x-request-id": `req-${id}` },
    delayBetweenMs,
    chunks: [
      sse({ type: "response.created", response: { id: `resp-${id}` } }),
      sse({ type: "response.output_text.delta", item_id: `msg-${id}`, delta: text.slice(0, 3) }),
      sse({ type: "response.output_text.delta", item_id: `msg-${id}`, delta: text.slice(3) }),
      sse({ type: "response.output_text.done", item_id: `msg-${id}`, text }),
      sse({ type: "response.completed", response: {
        id: `resp-${id}`, status: "completed", service_tier: "default",
        usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50, input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 2 } },
      } }),
    ],
  };
}

async function localServer(scenarios: readonly FakeSseScenario[]) {
  const server = await startFakeSseServer(scenarios);
  servers.push(server);
  const factory = vi.fn((credentials: CredentialProvider) => new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, credentialProvider: credentials }));
  return { server, factory };
}

function storedState(stateRoot: string, id?: string) {
  if (id === undefined) {
    const directories = readdirSync(path.join(stateRoot, "threads"));
    expect(directories).toHaveLength(1);
    const manifest = JSON.parse(readFileSync(path.join(stateRoot, "threads", directories[0]!, "journal.manifest.json"), "utf8")) as { threadId: string };
    id = manifest.threadId;
  }
  const records = SegmentedThreadJournal.readRecords(threadId(id), stateRoot, { stateDirectoryHooks: testStateDirectoryHooks });
  expect(JSON.stringify(records)).not.toContain(secret);
  return replayThread(records);
}

function assertRequest(server: FakeSseServer, index: number, text: string) {
  const captured = server.requests[index]!;
  expect(captured).toMatchObject({ method: "POST", url: "/v1/responses" });
  expect(captured.headers.authorization).toBe(`Bearer ${secret}`);
  const body = JSON.parse(captured.body) as { model: string; store: boolean; stream: boolean; temperature?: number; input: unknown[]; tools: Array<{ name: string; parameters: unknown }> };
  expect(body).toMatchObject({ model, store: false, stream: true });
  expect(body.input).toContainEqual({ role: "user", content: [{ type: "input_text", text }] });
  expect(body.tools.map((tool) => tool.name)).toEqual(["list_files", "read_file", "read_user_content", "search_text"]);
  expect(body.tools.find((tool) => tool.name === "read_file")?.parameters).toMatchObject({ type: "object", properties: { path: { type: "string" } }, required: ["path"] });
  expect(captured.body).not.toContain(secret);
  return body;
}

describe("OpenAI product surfaces over loopback SSE", () => {
  posixIt("runs natural-language exec through a real read tool and persists model identity and exact usage", async () => {
    const env = fixture();
    writeFileSync(path.join(env.workspace, "note.txt"), "fixture workspace content\n");
    const call = { type: "function_call", id: "fc-read", call_id: "call-read", name: "read_file", arguments: JSON.stringify({ path: "note.txt" }) };
    const { server, factory } = await localServer([
      { chunks: [
        sse({ type: "response.created", response: { id: "resp-read" } }),
        sse({ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } }),
        sse({ type: "response.output_item.done", output_index: 0, item: call }),
        sse({ type: "response.completed", response: { id: "resp-read", status: "completed" } }),
      ] },
      answerScenario("exec-final", "The note contains fixture workspace content."),
    ]);
    const prompt = "Read note.txt and summarize its contents.";
    const args = ["exec", ...env.args, "--temperature", "0.2", prompt];
    const config = readCliConfiguration(args.slice(1), "exec", env.configuration);
    const code = await runCli(args, env, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } });
    expect(code).toBe(0);
    expect(env.stdout.lines.join("")).toBe("The note contains fixture workspace content.\n");
    expect(env.stderr.lines.join("")).toContain("Model network: explicitly enabled");
    expect(env.stderr.lines.join("")).toContain("read-only");
    expect(env.stderr.lines.join("")).not.toContain(secret);
    expect(factory).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(2);
    expect(assertRequest(server, 0, prompt).temperature).toBe(0.2);
    const second = assertRequest(server, 1, prompt);
    const output = second.input.find((item) => (item as { type?: string }).type === "function_call_output") as { call_id: string; output: string };
    const returnedCall = second.input.find((item) => (item as { type?: string }).type === "function_call") as { call_id: string; name: string };
    expect(returnedCall.name).toBe("read_file");
    expect(output.call_id).toBe(returnedCall.call_id);
    expect(output.output).toBe("fixture workspace content\n");
    const state = storedState(env.state);
    expect(state.turns.at(-1)?.status).toBe("completed");
    expect(state.samplingSteps).toHaveLength(2);
    for (const step of state.samplingSteps) {
      expect(step.snapshot).toMatchObject({ configRevision: config.revision, model: { provider: "openai", model, parameters: { temperature: 0.2 } } });
    }
    expect(state.samplingSteps.at(-1)).toMatchObject({ usage: exactUsage, requestId: "req-exec-final" });
    expect(state.modelItems).toContainEqual(expect.objectContaining({ type: "tool_output", status: "ok", output: expect.objectContaining({ content: "fixture workspace content\n" }) }));
    expect(env.signals.listenerCount("SIGINT")).toBe(0);
  }, 30_000);

  posixIt("keeps exec --jsonl stdout protocol-only and ordered without an extra raw final answer", async () => {
    const env = fixture();
    const text = "JSONL fixture answer";
    const { server, factory } = await localServer([answerScenario("jsonl", text)]);
    expect(await runCli(["exec", ...env.args, "--jsonl", "Summarize this request."], env, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } })).toBe(0);
    const messages = env.stdout.messages();
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.every((message) => message["protocol"] === "nexora.jsonl" && message["v"] === 1)).toBe(true);
    expect(messages.map((message) => message["seq"])).toEqual(messages.map((_message, index) => index + 1));
    expect(messages.at(-1)).toMatchObject({ type: "result", status: "completed" });
    expect(env.stdout.lines).not.toContain(`${text}\n`);
    expect(env.stdout.lines.join("") + env.stderr.lines.join("")).not.toContain(secret);
    expect(server.requests).toHaveLength(1);
    expect(storedState(env.state).samplingSteps.at(-1)?.usage).toEqual(exactUsage);
  }, 30_000);

  posixIt("runs app-server stdio turns with one factory and stable model/config identity across thread creation", async () => {
    const env = fixture();
    const stdin = new PassThrough();
    const { server, factory } = await localServer([answerScenario("app-1", "First app answer"), answerScenario("app-2", "Second app answer")]);
    const args = ["app-server", ...env.args, "--thread", "thread-openai-app-1"];
    const config = readCliConfiguration(args.slice(1), "app-server", env.configuration);
    let stopped = false;
    const done = runCli(args, { ...env, stdin: stdin as unknown as NodeJS.ReadStream }, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } }).finally(() => { stopped = true; });
    const response = (id: number) => env.stdout.messages().find((message) => message["id"] === id);
    const notifications = () => env.stdout.messages().filter((message) => message["method"] !== undefined && message["id"] === undefined);
    async function rpc(id: number, method: string, params?: unknown) {
      stdin.write(`${request(id, method, params)}\n`);
      await waitFor(() => response(id) !== undefined);
      expect(response(id)).not.toHaveProperty("error");
      return response(id)?.["result"];
    }
    try {
      expect(await rpc(1, "initialize", { protocolRevision: 1, clientName: "offline-fixture" })).toMatchObject({ protocol: "nexora.app-server", revision: 1, threadId: "thread-openai-app-1" });
      expect(await rpc(2, "config/read")).toMatchObject({ modelName: model, configRevision: config.revision });
      expect(await rpc(3, "model/list")).toEqual({ models: [{ name: model }] });
      expect(await rpc(4, "turn/start", { prompt: "First app prompt" })).toMatchObject({ accepted: true });
      await waitFor(() => notifications().some((message) => message["method"] === "turn/completed"));
      expect(await rpc(5, "thread/read")).toMatchObject({ turns: [{ status: "completed", usage: exactUsage }] });
      expect(await rpc(6, "thread/create", { threadId: "thread-openai-app-2" })).toEqual({ threadId: "thread-openai-app-2" });
      expect(await rpc(7, "config/read")).toMatchObject({ modelName: model, configRevision: config.revision });
      expect(await rpc(8, "turn/start", { prompt: "Second app prompt" })).toMatchObject({ accepted: true });
      await waitFor(() => notifications().filter((message) => message["method"] === "turn/completed").length === 2);
      const seqs = notifications().map((message) => (message["params"] as { seq: number }).seq);
      expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(notifications().some((message) => message["method"] === "item/agentMessage/delta")).toBe(true);
      expect(await rpc(9, "thread/read")).toMatchObject({ lastSequence: seqs.at(-1), turns: [{ status: "completed", usage: exactUsage }] });
      expect(await rpc(10, "shutdown")).toEqual({ status: "shutdown" });
    } finally {
      stdin.end(`${request(11, "shutdown")}\n`);
      await waitFor(() => stopped);
      await done;
    }
    expect(await done).toBe(0);
    expect(factory).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(2);
    assertRequest(server, 0, "First app prompt");
    assertRequest(server, 1, "Second app prompt");
    for (const id of ["thread-openai-app-1", "thread-openai-app-2"]) {
      const step = storedState(env.state, id).samplingSteps.at(-1)!;
      expect(step.snapshot).toMatchObject({ configRevision: config.revision, model: { provider: "openai", model } });
      expect(step.usage).toEqual(exactUsage);
    }
    expect(env.stdout.lines.join("") + env.stderr.lines.join("")).not.toContain(secret);
    expect(env.signals.listenerCount("SIGINT")).toBe(0);
  }, 30_000);

  it("streams OpenAI through the TUI session transport and retains runtime identity on resume", async () => {
    const env = fixture();
    const { server, factory } = await localServer([answerScenario("tui-1", "Streaming TUI answer", 30), answerScenario("tui-2", "Resumed TUI answer")]);
    const config = readCliConfiguration(env.args, "tui", env.configuration);
    const runtime = await createProviderRuntime({ config, workspaceRoot: env.workspace, cwd: ".", allowModelNetwork: true, environment: env.configuration.environment, signal: new AbortController().signal, scriptedProvider: createScriptedChatProvider, overrides: { createOpenAiStreamClient: factory } });
    const openThread = (id: ReturnType<typeof threadId>) => AgentClient.open({ ...runtime, stateRoot: env.state, workspaceRoot: env.workspace, threadId: id, configRevision: config.revision, stateDirectoryHooks: testStateDirectoryHooks, durabilityHooks: testDurabilityHooks, enableProjection: false, idPrefix: "openai-tui-fixture" });
    const client = await openThread(threadId("thread-openai-tui-1"));
    const session = new TuiSession(client, { projection: false, openThread });
    try {
      expect(session.view().usage.modelName).toBe(model);
      const turn = session.submit("First TUI prompt");
      await waitFor(() => session.view().entries.some((entry) => entry.pending === true && entry.text?.startsWith("Str")));
      expect(session.view().running).toBe(true);
      await turn;
      expect(session.view()).toMatchObject({ status: "completed", running: false, usage: { modelName: model, exact: exactUsage } });
      expect(session.view().entries.filter((entry) => entry.pending)).toEqual([]);
      expect(session.view().entries).toContainEqual(expect.objectContaining({ kind: "agent", text: "Streaming TUI answer" }));
      expect(await session.resume(threadId("thread-openai-tui-2"))).toBe(true);
      await session.submit("Second TUI prompt");
      expect(session.view()).toMatchObject({ threadId: "thread-openai-tui-2", status: "completed", usage: { modelName: model, exact: exactUsage } });
      expect(session.view().entries).toContainEqual(expect.objectContaining({ kind: "agent", text: "Resumed TUI answer" }));
      expect(JSON.stringify(session.view())).not.toContain(secret);
    } finally {
      let stopped = false;
      const closed = session.close().finally(() => { stopped = true; });
      await waitFor(() => stopped);
      await closed;
    }
    expect(factory).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(2);
    assertRequest(server, 0, "First TUI prompt");
    assertRequest(server, 1, "Second TUI prompt");
    expect(storedState(env.state, "thread-openai-tui-2").samplingSteps.at(-1)?.snapshot).toMatchObject({ configRevision: config.revision, model: { provider: "openai", model } });
  }, 30_000);

  it.each([
    { name: "consent", omit: "--allow-model-network", extra: [], environment: { OPENAI_API_KEY: secret }, code: 2, error: "model_network_not_allowed" },
    { name: "credentials", omit: "", extra: [], environment: {}, code: 1, error: "credential_missing" },
    { name: "explicit model", omit: "--model", extra: [], environment: { OPENAI_API_KEY: secret }, code: 2, error: "openai_model_required" },
    { name: "write tools without durability acceptance", omit: "", extra: ["--allow-apply-patch"], environment: { OPENAI_API_KEY: secret }, code: 2, error: "openai_write_tools_require_durability_acceptance (write tools require --accept-process-crash-durability)" },
    { name: "model parameters", omit: "", extra: ["--temperature", "3"], environment: { OPENAI_API_KEY: secret }, code: 2, error: "CONFIG_INVALID" },
  ])("rejects missing/conflicting $name before storage or HTTP client creation", async (scenario) => {
    const env = fixture();
    const { server, factory } = await localServer([]);
    const args = env.args.filter((arg, index) => arg !== scenario.omit && !(scenario.omit === "--model" && env.args[index - 1] === "--model"));
    expect(await runCli(["exec", ...args, ...scenario.extra, "Explain this workspace."], env, "test", { ...env.options, configuration: { ...env.configuration, environment: scenario.environment }, providerRuntime: { createOpenAiStreamClient: factory } })).toBe(scenario.code);
    expect(env.stderr.lines.join("")).toContain(scenario.error);
    expect(env.stdout.lines).toEqual([]);
    expect(existsSync(env.state)).toBe(false);
    expect(factory).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
    expect(env.stderr.lines.join("")).not.toContain(secret);
    expect(env.signals.listenerCount("SIGINT")).toBe(0);
  }, 30_000);

  posixIt("keeps --fake offline even when isolated user config and environment select OpenAI", async () => {
    const env = fixture();
    mkdirSync(path.join(env.home, ".nexora"), { mode: 0o700 });
    writeFileSync(path.join(env.home, ".nexora", "config.jsonc"), JSON.stringify({ schemaVersion: 1, provider: "openai", modelName: model }), { mode: 0o600 });
    const { server, factory } = await localServer([]);
    const code = await runCli(["exec", "--fake", "--workspace", env.workspace, "--state-dir", env.state, "Offline fake prompt"], env, "test", { ...env.options, configuration: { ...env.configuration, environment: { OPENAI_API_KEY: secret, NEXORA_PROVIDER: "openai", NEXORA_MODEL: model } }, providerRuntime: { createOpenAiStreamClient: factory } });
    expect(code).toBe(0);
    expect(env.stdout.messages().at(-1)).toMatchObject({ type: "turn", status: "completed" });
    expect(env.stderr.lines.join("")).not.toContain("Model network");
    expect(factory).not.toHaveBeenCalled();
    expect(server.requests).toHaveLength(0);
    expect(storedState(env.state).samplingSteps.at(-1)?.snapshot.model).toMatchObject({ provider: "scripted", model: "fake-exec-model" });
    expect(env.stdout.lines.join("") + env.stderr.lines.join("")).not.toContain(secret);
  }, 30_000);
});
