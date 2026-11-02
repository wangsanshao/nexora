import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient } from "../../src/application/client/agent-client.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { AppServer } from "../../src/app-server/server.js";
import { createScriptedChatProvider } from "../../src/cli/scripted-chat-provider.js";
import { threadId } from "../../src/domain/model.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { InputFeed, OutputSink, waitFor } from "./harness.js";

const fixtureDirectory = new URL("../fixtures/", import.meta.url);
const thread = threadId("thread-app-server-fixture");

function fixture(name: string): string {
  return readFileSync(new URL(name, fixtureDirectory), "utf8").replace(/\r\n/g, "\n");
}

function requests(): string[] {
  return fixture("app-server-session-input.ndjson")
    .split("\n")
    .filter((line) => line.length > 0);
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-app-server-fixture-"));
  roots.push(root);
  return root;
}

/**
 * The app-server fixture records one complete session byte for byte.
 *
 * Determinism comes from: a fixed Thread id, a fixed `idPrefix`, and an
 * explicit `instanceId` (production clients omit it). The scripted provider has
 * no timestamps, so ids, hashes and sequences are stable across runs and
 * platforms.
 */
describe("app-server golden session fixture", () => {
  it("replays the recorded request set to the recorded response stream", async () => {
    const stateRoot = tempRoot();
    const clientOptions = {
      stateRoot,
      threadId: thread,
      workspaceRoot: stateRoot,
      provider: createScriptedChatProvider(),
      tools: new ToolRegistry(),
      modelName: "scripted-chat",
      configRevision: "config-1",
      idPrefix: "app-server-fixture",
      instanceId: "fixture01",
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
    };
    const client = await AgentClient.open(clientOptions);
    const input = new InputFeed();
    const output = new OutputSink();
    const diagnostics: string[] = [];
    const server = new AppServer({
      client,
      openThread: () => AgentClient.open(clientOptions),
      stdin: input,
      stdout: output as unknown as NodeJS.WritableStream,
      stderr: { write: (text: string) => diagnostics.push(text) },
      newThreadId: () => "thread-app-server-fixture-unused",
    });
    const done = server.run();

    const script = requests();
    expect(script).toHaveLength(4);
    const responses = () => output.messages().filter((message) => message["id"] !== undefined);
    const notifications = () => output.messages().filter((message) => message["method"] !== undefined && message["id"] === undefined);

    try {
      input.push(script[0]!);
      await waitFor(() => responses().some((message) => message["id"] === 1));

      input.push(script[1]!);
      await waitFor(() => notifications().some((message) => message["method"] === "turn/completed"));

      input.push(script[2]!);
      await waitFor(() => responses().some((message) => message["id"] === 3));

      input.push(script[3]!);
      await expect(done).resolves.toBe(0);
    } finally {
      input.end();
      await done.catch(() => undefined);
    }

    const messages = output.messages();
    expect(messages).toHaveLength(12);
    expect(diagnostics).toEqual([]);
    const expected = fixture("app-server-stream.ndjson");
    expect(output.lines.join("")).toBe(expected);

    for (const line of output.lines) {
      expect(line.endsWith("\n")).toBe(true);
      expect(() => JSON.parse(line)).not.toThrow();
    }

    const seqs = notifications().map((message) => (message["params"] as { seq: number }).seq);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(notifications()[1]).toMatchObject({
      method: "item/started",
      params: { itemType: "user_message", itemId: "app-server-fixture-fixture0-model-item-1" },
    });
    expect(notifications()[2]).toMatchObject({
      method: "item/completed",
      params: { itemType: "user_message", itemId: "app-server-fixture-fixture0-model-item-1" },
    });
  }, 30_000);
});
