import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient } from "../../src/application/client/agent-client.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { createScriptedChatProvider } from "../../src/cli/scripted-chat-provider.js";
import { threadId } from "../../src/domain/model.js";
import { InProcessApprovalController } from "../../src/tui/approval-controller.js";
import { TuiSession } from "../../src/tui/session.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { approvalResolverInput } from "./approval-fixture.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-tui-session-"));
  roots.push(root);
  return root;
}

async function openClient(stateRoot: string): Promise<AgentClient> {
  return AgentClient.open({
    stateRoot,
    threadId: threadId("thread-tui-session"),
    workspaceRoot: stateRoot,
    provider: createScriptedChatProvider(),
    tools: new ToolRegistry(),
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "tui-session",
  });
}

function deferred(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  return { promise, release: () => release() };
}

async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const streamedModel: ResolvedModel = {
  provider: "scripted",
  model: "tui-stream",
  capabilities: {
    toolCalls: false,
    parallelToolCalls: false,
    reasoningSummaries: false,
    providerOpaqueState: false,
    structuredOutput: false,
  },
  opaqueStateCompatibilityKey: null,
};

function gatedTextProvider(chunks: readonly string[], text: string, gate: Promise<void>): ModelProvider {
  return {
    id: "scripted",
    async resolveModel() {
      return streamedModel;
    },
    sample(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "response.started", responseId: "response-1", requestId: "request-1" } satisfies ModelStreamEvent;
          for (const delta of chunks) {
            yield { type: "output_text.delta", providerItemId: "provider-text-1", delta } satisfies ModelStreamEvent;
          }
          await gate;
          yield { type: "output_text.done", providerItemId: "provider-text-1", text } satisfies ModelStreamEvent;
          yield { type: "response.completed", responseId: "response-1" } satisfies ModelStreamEvent;
        },
      };
    },
  };
}

describe("TuiSession", () => {
  it("starts idle and turns a submitted prompt into a transcript", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.view()).toMatchObject({ status: "idle", running: false, entries: [], notice: null });

      await session.submit("hi");
      const view = session.view();
      expect(view.status).toBe("completed");
      expect(view.running).toBe(false);
      expect(view.entries.map((entry) => entry.kind)).toEqual(["user", "agent"]);
      expect(view.entries[0]?.text).toBe("hi");
      expect(view.entries[1]?.text).toBe("Echo: hi");
      expect(view.notice).toBeNull();
      expect(view.projection).toBe(false);
      expect(view.durabilityVerified).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("notifies observers on every durable event and after submit", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: true });
    let notifications = 0;
    const unsubscribe = session.onChange(() => (notifications += 1));
    try {
      await session.submit("count me");
      expect(notifications).toBeGreaterThan(1);
      expect(session.view().projection).toBe(true);
      const before = notifications;
      unsubscribe();
      await session.submit("again");
      expect(notifications).toBe(before);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("shows advisory stream text until the durable item replaces it", async () => {
    const gate = deferred();
    const provider = gatedTextProvider(["Hel", "lo"], "Hello", gate.promise);
    const client = await AgentClient.open({
      stateRoot: tempRoot(),
      threadId: threadId("thread-tui-stream"),
      workspaceRoot: tempRoot(),
      provider,
      tools: new ToolRegistry(),
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "tui-stream",
    });
    const session = new TuiSession(client, { projection: false });
    try {
      const submitted = session.submit("hi");
      await until(() => session.view().entries.some((entry) => entry.pending === true));

      const streaming = session.view().entries.filter((entry) => entry.pending === true);
      expect(streaming).toHaveLength(1);
      expect(streaming[0]).toMatchObject({ kind: "agent", text: "Hello" });

      gate.release();
      await submitted;

      const entries = session.view().entries;
      expect(entries.filter((entry) => entry.pending === true)).toEqual([]);
      expect(entries.map((entry) => entry.kind)).toEqual(["user", "agent"]);
      expect(entries[1]?.text).toBe("Hello");
    } finally {
      await session.close();
    }
  }, 30_000);

  it("surfaces pending approvals and resolves them from the modal actions", async () => {
    const controller = new InProcessApprovalController();
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, approval: controller });
    try {
      const pending = controller.resolver.resolve(approvalResolverInput());
      await until(() => session.view().approval !== null);
      expect(session.view().approval).toMatchObject({
        toolName: "apply_patch",
        risk: "write",
        target: "src/a.ts",
        title: "approval · apply_patch (write)",
      });

      expect(session.approve()).toBe(true);
      await expect(pending).resolves.toEqual({ status: "approved", reason: null });
      expect(session.view().approval).toBeNull();
      expect(session.deny()).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("cancels a pending approval when the session closes", async () => {
    const controller = new InProcessApprovalController();
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, approval: controller });
    const pending = controller.resolver.resolve(approvalResolverInput());

    await session.close();
    await expect(pending).resolves.toEqual({ status: "cancelled", reason: "tui_closed" });
  }, 30_000);

  it("reports when a Turn is already running", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      const running = new Promise<void>((resolve) => {
        const unsubscribe = session.onChange(() => {
          if (session.view().running) {
            unsubscribe();
            resolve();
          }
        });
      });
      const first = session.submit("first");
      await running;
      await session.submit("second");
      expect(session.view().notice).toBe("A Turn is already running");
      await first;
      expect(session.view().entries.filter((entry) => entry.kind === "user").map((entry) => entry.text)).toEqual(["first"]);
    } finally {
      await session.close();
    }
  }, 30_000);
});
