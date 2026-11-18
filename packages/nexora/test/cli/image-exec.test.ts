import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenAiResponsesSdkClient } from "../../src/adapters/model/openai-responses-sdk-client.js";
import { SegmentedThreadJournal } from "../../src/adapters/persistence/segmented-thread-journal.js";
import type { CliRunOptions } from "../../src/cli/run-cli.js";
import { runCli } from "../fixtures/isolated-cli.js";
import { threadId } from "../../src/domain/model.js";
import { replayThread } from "../../src/domain/reducer.js";
import { imageInputLimits } from "../../src/domain/image-input.js";
import type { CredentialProvider } from "../../src/ports/credential-provider.js";
import { testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { OutputSink } from "../app-server/harness.js";
import { startFakeSseServer, type FakeSseScenario, type FakeSseServer } from "../fakes/fake-sse-server.js";
import { JPEG_IMAGE, PNG_IMAGE } from "../fixtures/image-input-fixture.js";

const model = "dummy-image-fixture";
const secret = "sk-dummy-image-fixture-never-live";
const roots: string[] = [];
const servers: FakeSseServer[] = [];

const posixIt = it.runIf(process.platform !== "win32");

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-image-exec-"));
  roots.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(path.join(workspace, "images"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(workspace, "images", "one.png"), PNG_IMAGE);
  writeFileSync(path.join(workspace, "images", "two.jpg"), JPEG_IMAGE);
  const state = path.join(root, "state");
  const configuration = { homeDirectory: home, environment: { OPENAI_API_KEY: secret } };
  const signals = new EventEmitter();
  const options: CliRunOptions = { configuration, signals, projection: { enabled: false } };
  const args = ["--workspace", workspace, "--state-dir", state, "--provider", "openai", "--model", model, "--allow-model-network"];
  const stdout = new OutputSink();
  const stderr = new OutputSink();
  return { workspace, state, configuration, options, signals, stdout, stderr, args };
}

function sse(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function answerScenario(id: string, text: string): FakeSseScenario {
  return {
    headers: { "x-request-id": `req-${id}` },
    chunks: [
      sse({ type: "response.created", response: { id: `resp-${id}` } }),
      sse({ type: "response.output_text.delta", item_id: `msg-${id}`, delta: text }),
      sse({ type: "response.output_text.done", item_id: `msg-${id}`, text }),
      sse({ type: "response.completed", response: { id: `resp-${id}`, status: "completed" } }),
    ],
  };
}

async function localServer(scenarios: readonly FakeSseScenario[]) {
  const server = await startFakeSseServer(scenarios);
  servers.push(server);
  const factory = vi.fn((credentials: CredentialProvider) => new OpenAiResponsesSdkClient({ baseUrl: server.baseUrl, credentialProvider: credentials }));
  return { server, factory };
}

interface UserContentPart {
  readonly type: string;
  readonly text?: string;
  readonly image_url?: string;
  readonly detail?: string;
}

function userContent(body: string): readonly UserContentPart[] {
  const parsed = JSON.parse(body) as { input: Array<{ role?: string; content?: UserContentPart[] }> };
  const user = parsed.input.find((item) => item.role === "user");
  return user?.content ?? [];
}

function imagePart(bytes: Buffer, mediaType: string): UserContentPart {
  return { type: "input_image", image_url: `data:${mediaType};base64,${bytes.toString("base64")}`, detail: "low" };
}

function storedRecords(stateRoot: string) {
  const directories = readdirSync(path.join(stateRoot, "threads"));
  expect(directories).toHaveLength(1);
  const manifest = JSON.parse(readFileSync(path.join(stateRoot, "threads", directories[0]!, "journal.manifest.json"), "utf8")) as { threadId: string };
  return SegmentedThreadJournal.readRecords(threadId(manifest.threadId), stateRoot, { stateDirectoryHooks: testStateDirectoryHooks });
}

function storedArtifactBytes(stateRoot: string): Buffer {
  const threadRoot = path.join(stateRoot, "threads", readdirSync(path.join(stateRoot, "threads"))[0]!);
  const artifactsRoot = path.join(threadRoot, "artifacts", "sha256");
  const shard = readdirSync(artifactsRoot)[0]!;
  return readFileSync(path.join(artifactsRoot, shard, readdirSync(path.join(artifactsRoot, shard))[0]!));
}

describe("exec image submission over loopback SSE", () => {
  posixIt("sends an attached image with no prompt and persists only an artifact reference", async () => {
    const env = fixture();
    const { server, factory } = await localServer([answerScenario("image-only", "A single pixel.")]);

    const code = await runCli(
      ["exec", ...env.args, "--image", "images/one.png"],
      env, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } },
    );

    expect(code).toBe(0);
    expect(env.stdout.lines.join("")).toBe("A single pixel.\n");
    expect(server.requests).toHaveLength(1);
    expect(userContent(server.requests[0]!.body)).toEqual([imagePart(PNG_IMAGE, "image/png")]);
    expect(server.requests[0]!.body).not.toContain(secret);

    const records = storedRecords(env.state);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(PNG_IMAGE.toString("base64"));
    expect(serialized).not.toContain("input_image");
    expect(storedArtifactBytes(env.state).equals(PNG_IMAGE)).toBe(true);
    expect(replayThread(records).turns.at(-1)?.status).toBe("completed");
    expect(env.signals.listenerCount("SIGINT")).toBe(0);
  }, 30_000);

  posixIt("keeps prompt text before images in the order the caller named them", async () => {
    const env = fixture();
    const { server, factory } = await localServer([answerScenario("ordered", "Compared.")]);

    expect(await runCli(
      ["exec", ...env.args, "--image", "images/two.jpg", "--image", "images/one.png", "Compare both images."],
      env, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } },
    )).toBe(0);

    expect(userContent(server.requests[0]!.body)).toEqual([
      { type: "input_text", text: "Compare both images." },
      imagePart(JPEG_IMAGE, "image/jpeg"),
      imagePart(PNG_IMAGE, "image/png"),
    ]);
  }, 30_000);

  posixIt("rejects an unreadable image before creating storage or any request", async () => {
    const env = fixture();
    const { server, factory } = await localServer([answerScenario("unused", "never")]);

    expect(await runCli(
      ["exec", ...env.args, "--image", "images/missing.png", "Describe."],
      env, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } },
    )).toBe(2);

    expect(env.stderr.lines.join("")).toContain("image_file_unreadable");
    expect(env.stdout.lines.join("")).not.toContain("never");
    expect(server.requests).toHaveLength(0);
    expect(factory).not.toHaveBeenCalled();
    expect(existsSync(env.state)).toBe(false);
  }, 30_000);

  posixIt("rejects unsupported bytes before storage or network", async () => {
    const env = fixture();
    writeFileSync(path.join(env.workspace, "images", "fake.png"), "not an image");
    const { server, factory } = await localServer([answerScenario("unused", "never")]);

    expect(await runCli(
      ["exec", ...env.args, "--image", "images/fake.png", "Describe."],
      env, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } },
    )).toBe(2);

    expect(env.stderr.lines.join("")).toContain("unsupported_image_format");
    expect(server.requests).toHaveLength(0);
    expect(existsSync(env.state)).toBe(false);
  }, 30_000);

  posixIt("rejects more images than the request accepts", async () => {
    const env = fixture();
    const { server, factory } = await localServer([answerScenario("unused", "never")]);
    const many = Array.from({ length: imageInputLimits.maxImages + 1 }, () => "images/one.png");

    expect(await runCli(
      ["exec", ...env.args, ...many.flatMap((image) => ["--image", image]), "Describe."],
      env, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } },
    )).toBe(2);

    expect(env.stderr.lines.join("")).toContain("image_file_count_exceeded");
    expect(server.requests).toHaveLength(0);
    expect(existsSync(env.state)).toBe(false);
  }, 30_000);

  posixIt("rejects images for a non-OpenAI surface and for the fake preview", async () => {
    const env = fixture();
    const scripted = ["--workspace", env.workspace, "--state-dir", env.state];

    expect(await runCli(["exec", ...scripted, "--image", "images/one.png", "Describe."], env, "test", env.options)).toBe(2);
    expect(env.stderr.lines.join("")).toContain("--image requires an image-capable provider");

    const fakeStdout = new OutputSink();
    const fakeStderr = new OutputSink();
    expect(await runCli(["exec", "--fake", "--image", "images/one.png", "Describe."], { stdout: fakeStdout, stderr: fakeStderr }, "test")).toBe(2);
    expect(fakeStderr.lines.join("")).toContain("Fake exec does not accept images");
    expect(existsSync(env.state)).toBe(false);
  }, 30_000);

  posixIt("streams protocol-only JSONL for an image Turn", async () => {
    const env = fixture();
    const { server, factory } = await localServer([answerScenario("jsonl-image", "Seen.")]);

    expect(await runCli(
      ["exec", ...env.args, "--jsonl", "--image", "images/one.png"],
      env, "test", { ...env.options, providerRuntime: { createOpenAiStreamClient: factory } },
    )).toBe(0);

    const messages = env.stdout.messages();
    expect(messages.every((message) => message["protocol"] === "nexora.jsonl")).toBe(true);
    expect(messages.at(-1)).toMatchObject({ type: "result", status: "completed" });
    expect(userContent(server.requests[0]!.body)).toEqual([imagePart(PNG_IMAGE, "image/png")]);
  }, 30_000);
});
