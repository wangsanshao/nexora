import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentClient } from "../../src/application/client/agent-client.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { createScriptedChatProvider } from "../../src/cli/scripted-chat-provider.js";
import { threadId } from "../../src/domain/model.js";
import { TuiSession } from "../../src/tui/session.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";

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
