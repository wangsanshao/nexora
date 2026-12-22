import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ImageFileError } from "../../src/adapters/images/node-image-file-reader.js";
import type { ClipboardImageOutcome } from "../../src/adapters/images/clipboard-image-reader.js";
import type { ClipboardWriteOutcome } from "../../src/adapters/terminal/clipboard-writer.js";
import { AgentClient } from "../../src/application/client/agent-client.js";
import { checkForUpdate as checkForUpdateService } from "../../src/application/update/update-service.js";
import type { RunUpdateOptions, RunUpdateResult, UpdateCheckOptions, UpdateCheckResult } from "../../src/application/update/update-service.js";
import { PolicyEngine } from "../../src/application/tools/policy-engine.js";
import { BypassApprovalSwitch } from "../../src/application/tools/bypass-approval-switch.js";
import { ToolRegistry } from "../../src/application/tools/tool-registry.js";
import { createNodeApplyPatchTool } from "../../src/adapters/tools/node-apply-patch-tool.js";
import { createFakeReadFileTool } from "../../src/application/tools/fake-tools.js";
import { HeuristicTokenEstimator } from "../../src/adapters/model/heuristic-token-estimator.js";
import { createScriptedChatProvider } from "../../src/cli/scripted-chat-provider.js";
import { threadId } from "../../src/domain/model.js";
import { imageInputLimits } from "../../src/domain/image-input.js";
import { InProcessApprovalController } from "../../src/tui/approval-controller.js";
import { InputHistoryStore } from "../../src/tui/input-history.js";
import type { TuiMcpServerSummary } from "../../src/tui/mcp-panel.js";
import type { UrlOpenOutcome } from "../../src/adapters/terminal/url-opener.js";
import type { TuiEntry } from "../../src/tui/transcript.js";
import { TuiSession, parsePastedImagePaths, type TuiDeltaScheduler, type TuiSessionOptions, defaultScrollSpeed, parseScrollSpeed } from "../../src/tui/session.js";
import { ModelProviderError, type ModelProvider, type ModelRequest, type ModelStreamEvent, type ResolvedModel } from "../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { approvalResolverInput } from "./approval-fixture.js";
import { JPEG_IMAGE, PNG_IMAGE } from "../fixtures/image-input-fixture.js";

function patchProvider(argumentsJson: string): ModelProvider {
  let call = 0;
  return {
    id: "scripted",
    async resolveModel() {
      return {
        ...streamedModel,
        capabilities: { ...streamedModel.capabilities, toolCalls: true },
      };
    },
    sample(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      call += 1;
      const events: ModelStreamEvent[] = call === 1
        ? [
            { type: "response.started", responseId: "response-patch-1", requestId: "request-patch-1" },
            { type: "tool_call.started", providerItemId: "provider-tool-patch", providerCallId: "provider-call-patch", providerOutputIndex: 0, name: "apply_patch" },
            { type: "tool_call.done", providerItemId: "provider-tool-patch", providerCallId: "provider-call-patch", providerOutputIndex: 0, name: "apply_patch", argumentsJson },
            { type: "response.completed", responseId: "response-patch-1" },
          ]
        : [
            { type: "response.started", responseId: "response-patch-2", requestId: "request-patch-2" },
            { type: "output_text.done", providerItemId: "text-patch", text: "patched" },
            { type: "response.completed", responseId: "response-patch-2" },
          ];
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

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

async function openClient(stateRoot: string, id = "thread-tui-session"): Promise<AgentClient> {
  return AgentClient.open({
    stateRoot,
    threadId: threadId(id),
    workspaceRoot: stateRoot,
    provider: createScriptedChatProvider(),
    tools: new ToolRegistry(),
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "tui-session",
    resolveModelProvider: async () => createScriptedChatProvider(),
  });
}

/** A scripted provider that emits one `read_file` call per step, then a final text. */
function scriptedToolsProvider(calls: readonly { readonly path: string }[]): ModelProvider {
  let call = 0;
  return {
    id: "scripted",
    async resolveModel() {
      return { ...streamedModel, capabilities: { ...streamedModel.capabilities, toolCalls: true } };
    },
    sample(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      call += 1;
      const events: ModelStreamEvent[] = [];
      if (call <= calls.length) {
        const path = calls[call - 1]!.path;
        events.push({ type: "response.started", responseId: `response-tool-${call}`, requestId: `request-tool-${call}` });
        events.push({ type: "tool_call.started", providerItemId: `tool-${call}`, providerCallId: `call-${call}`, providerOutputIndex: 0, name: "read_file" });
        events.push({ type: "tool_call.done", providerItemId: `tool-${call}`, providerCallId: `call-${call}`, providerOutputIndex: 0, name: "read_file", argumentsJson: JSON.stringify({ path }) });
        events.push({ type: "response.completed", responseId: `response-tool-${call}` });
      } else {
        events.push({ type: "response.started", responseId: "response-final", requestId: "request-final" });
        events.push({ type: "output_text.done", providerItemId: "text-final", text: "done" });
        events.push({ type: "response.completed", responseId: "response-final" });
      }
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

async function openToolSession(stateRoot: string, paths: readonly string[]): Promise<TuiSession> {
  const tools = new ToolRegistry();
  tools.register(createFakeReadFileTool({
    files: Object.fromEntries(paths.map((path) => [path, `content of ${path}`])),
  }));
  const client = await AgentClient.open({
    stateRoot,
    threadId: threadId("thread-tui-focus"),
    workspaceRoot: stateRoot,
    provider: scriptedToolsProvider(paths.map((path) => ({ path }))),
    tools,
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "tui-focus",
  });
  return new TuiSession(client, { projection: false });
}

function deferred(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  return { promise, release: () => release() };
}

async function waitForApprovalOrTurnEnd(session: TuiSession, turn: Promise<void>): Promise<"approval" | "done"> {
  let ended = false;
  void turn.then(() => {
    ended = true;
  });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (session.view().approval) return "approval";
    if (ended) return "done";
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for an approval or the end of the Turn");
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
    imageInput: false,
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
      // durabilityVerified is `tier === "os-crash"`: true on macOS APFS (ADR-0057),
      // false on platforms still at process-crash/none.
      expect(view.durabilityVerified).toBe(view.durabilityTier === "os-crash");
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

  it("toggles the approval bypass and surfaces the state with a notice", async () => {
    const controller = new InProcessApprovalController();
    const bypass = new BypassApprovalSwitch(controller.resolver);
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, approval: controller, bypass });
    try {
      expect(session.view().bypass).toBe(false);

      expect(session.toggleBypass()).toBe(true);
      expect(session.view().bypass).toBe(true);
      expect(session.view().notice).toMatchObject({ text: "bypass ON — approvals auto-approved", tone: "danger" });

      expect(session.toggleBypass()).toBe(false);
      expect(session.view().bypass).toBe(false);
      expect(session.view().notice).toMatchObject({ text: "bypass OFF — approvals require confirmation", tone: "muted" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports bypass unavailable when no switch was wired", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.view().bypass).toBe(false);
      expect(session.toggleBypass()).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens the /permissions picker on the current tier, moves and confirms a tier", async () => {
    const controller = new InProcessApprovalController();
    const bypass = new BypassApprovalSwitch(controller.resolver);
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, approval: controller, bypass });
    try {
      expect(session.openPermissionsPicker()).toBe(true);
      expect(session.view().permissionsPicker).toMatchObject({ index: 0 });
      expect(session.view().permissionsPicker?.items.map((tier) => tier.id)).toEqual(["interactive", "bypass"]);

      expect(session.movePermissionsPicker(1)).toBe(true);
      expect(session.view().permissionsPicker?.index).toBe(1);

      expect(session.confirmPermissionsPicker()).toBe(true);
      expect(session.view().permissionsPicker).toBeNull();
      expect(session.view().bypass).toBe(true);
      expect(session.view().notice).toMatchObject({ text: "bypass ON — approvals auto-approved", tone: "danger" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("highlights the bypass tier when reopened and switches back to interactive", async () => {
    const controller = new InProcessApprovalController();
    const bypass = new BypassApprovalSwitch(controller.resolver, { initial: true });
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, approval: controller, bypass });
    try {
      expect(session.openPermissionsPicker()).toBe(true);
      expect(session.view().permissionsPicker?.index).toBe(1);

      expect(session.movePermissionsPicker(-1)).toBe(true);
      expect(session.confirmPermissionsPicker()).toBe(true);
      expect(session.view().bypass).toBe(false);
      expect(session.view().notice).toMatchObject({ text: "bypass OFF — approvals require confirmation", tone: "muted" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("closes the /permissions picker without changing state", async () => {
    const controller = new InProcessApprovalController();
    const bypass = new BypassApprovalSwitch(controller.resolver);
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, approval: controller, bypass });
    try {
      expect(session.openPermissionsPicker()).toBe(true);
      session.movePermissionsPicker(1);
      session.closePermissionsPicker();
      expect(session.view().permissionsPicker).toBeNull();
      expect(session.view().bypass).toBe(false);
      expect(session.confirmPermissionsPicker()).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports a fixed session when /permissions confirms without a wired switch", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.openPermissionsPicker()).toBe(true);
      expect(session.view().permissionsPicker?.index).toBe(0);
      expect(session.confirmPermissionsPicker()).toBe(true);
      expect(session.view().bypass).toBe(false);
      expect(session.view().notice).toMatchObject({ text: "Permissions are fixed for this session", tone: "muted" });
    } finally {
      await session.close();
    }
  }, 30_000);

  // apply_patch requires POSIX directory fsync (ADR-0031), which Windows does
  // not support; every apply_patch adapter/CLI suite is already gated off on
  // win32 via `describe.runIf(process.platform !== "win32")`. On Windows the
  // write tool therefore fails before commit and the card stays "error". The
  // bypass auto-approval itself is platform-independent and covered by
  // bypass-approval-switch.test.ts plus the TUI toggle/picker tests, while the
  // POSIX run keeps the end-to-end apply_patch auto-approval coverage.
  it.skipIf(process.platform === "win32")("auto-approves tool calls while bypass is on", async () => {
    const workspace = tempRoot();
    const target = path.join(workspace, "a.txt");
    writeFileSync(target, "hello\nworld\n");
    const expectedSha256 = `sha256:${createHash("sha256").update(readFileSync(target)).digest("hex")}`;
    const controller = new InProcessApprovalController();
    const bypass = new BypassApprovalSwitch(controller.resolver, { initial: true });
    const tools = new ToolRegistry();
    tools.register(createNodeApplyPatchTool({ workspaceRoot: workspace }));
    const client = await AgentClient.open({
      stateRoot: tempRoot(),
      threadId: threadId("thread-tui-bypass"),
      workspaceRoot: workspace,
      provider: patchProvider(JSON.stringify({
        changes: [{ relativePath: "a.txt", expectedSha256, find: "world", replace: "nexora" }],
      })),
      tools,
      toolPolicy: new PolicyEngine({ policyRevision: "policy-1", permissionProfile: "dangerous-host-access", approvalMode: "on-risk" }),
      approvalResolver: bypass.resolver,
      sideEffectSafetyGate: { decide: () => ({ outcome: "allow" }) },
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "tui-bypass",
    });
    const session = new TuiSession(client, { projection: false, approval: controller, bypass });
    try {
      expect(session.view().bypass).toBe(true);
      await session.submit("patch it");
      // No manual approval was issued: the switch auto-approved the write tool.
      expect(controller.current()).toBeNull();
      const call = session.view().entries.find((entry) => entry.kind === "tool_call");
      expect(call?.title).toBe("apply_patch");
      expect(call?.status).toBe("ok");
      if (process.platform !== "win32") {
        expect(readFileSync(target, "utf8")).toBe("hello\nnexora\n");
      }
    } finally {
      await session.close();
    }
  }, 30_000);

  it("renders a diff card for an approved apply_patch call", async () => {
    const workspace = tempRoot();
    const target = path.join(workspace, "a.txt");
    writeFileSync(target, "hello\nworld\n");
    const expectedSha256 = `sha256:${createHash("sha256").update(readFileSync(target)).digest("hex")}`;
    const controller = new InProcessApprovalController();
    const tools = new ToolRegistry();
    tools.register(createNodeApplyPatchTool({ workspaceRoot: workspace }));
    const client = await AgentClient.open({
      stateRoot: tempRoot(),
      threadId: threadId("thread-tui-patch"),
      workspaceRoot: workspace,
      provider: patchProvider(JSON.stringify({
        changes: [{ relativePath: "a.txt", expectedSha256, find: "world", replace: "nexora" }],
      })),
      tools,
      toolPolicy: new PolicyEngine({ policyRevision: "policy-1", permissionProfile: "workspace-write", approvalMode: "on-risk" }),
      approvalResolver: controller.resolver,
      sideEffectSafetyGate: { decide: () => ({ outcome: "allow" }) },
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "tui-patch",
    });
    const session = new TuiSession(client, { projection: false, approval: controller });
    try {
      const submitted = session.submit("patch it");
      const purposes: Array<string | null> = [];
      for (let index = 0; index < 5; index += 1) {
        const outcome = await waitForApprovalOrTurnEnd(session, submitted);
        if (outcome === "done") break;
        const approval = session.view().approval;
        purposes.push(approval?.purpose ?? null);
        if (purposes.length === 1) {
          expect(approval).toMatchObject({ toolName: "apply_patch", risk: "write", target: "a.txt" });
        }
        expect(session.approve()).toBe(true);
      }
      await submitted;
      expect(purposes).toContain("execution");

      const call = session.view().entries.find((entry) => entry.kind === "tool_call");
      expect(call?.title).toBe("apply_patch");
      expect(call?.summary).toBe("1 file (+1 -1)");
      expect(call?.details).toEqual(["a.txt (+1 -1)", "- world", "+ nexora"]);
      // Windows patch execution needs the ACL/durability path the CLI tests also skip;
      // the card itself is platform-independent.
      if (process.platform !== "win32") {
        expect(readFileSync(target, "utf8")).toBe("hello\nnexora\n");
      }
    } finally {
      await session.close();
    }
  }, 30_000);

  it("lists Threads and resumes the selected one", async () => {
    const stateRoot = tempRoot();
    const first = await openClient(stateRoot, "thread-picker-a");
    const opened: string[] = [];
    const session = new TuiSession(first, {
      projection: false,
      catalog: {
        list: async () => [
          { threadId: threadId("thread-picker-a"), lifecycle: "active", updatedAtMs: 1, activeTurnId: null },
          { threadId: threadId("thread-picker-b"), lifecycle: "active", updatedAtMs: 2, activeTurnId: null },
        ],
      },
      openThread: (id) => {
        opened.push(id);
        return openClient(stateRoot, id);
      },
    });
    try {
      await session.openPicker();
      expect(session.view().picker?.items.map((item) => item.threadId)).toEqual(["thread-picker-a", "thread-picker-b"]);
      expect(session.view().picker?.index).toBe(0);

      expect(session.movePicker(1)).toBe(true);
      expect(session.movePicker(1)).toBe(true);
      expect(session.view().picker?.index).toBe(1);

      await expect(session.confirmPicker()).resolves.toBe(true);
      expect(opened).toEqual(["thread-picker-b"]);
      expect(session.threadId).toBe("thread-picker-b");
      expect(session.view().picker).toBeNull();
      expect(session.view().entries).toEqual([]);

      await session.submit("in the second thread");
      expect(session.view().entries.map((entry) => entry.kind)).toEqual(["user", "agent"]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("closes the picker without switching when the current Thread is confirmed", async () => {
    const stateRoot = tempRoot();
    const client = await openClient(stateRoot, "thread-picker-self");
    const session = new TuiSession(client, {
      projection: false,
      catalog: {
        list: async () => [
          { threadId: threadId("thread-picker-self"), lifecycle: "active", updatedAtMs: 1, activeTurnId: null },
        ],
      },
      openThread: () => {
        throw new Error("must not reopen the current Thread");
      },
    });
    try {
      await session.openPicker();
      await expect(session.confirmPicker()).resolves.toBe(true);
      expect(session.threadId).toBe("thread-picker-self");
      expect(session.view().picker).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("refuses to resume while a Turn is running or when the Thread cannot open", async () => {
    const stateRoot = tempRoot();
    const gate = deferred();
    const client = await AgentClient.open({
      stateRoot,
      threadId: threadId("thread-picker-busy"),
      workspaceRoot: stateRoot,
      provider: gatedTextProvider(["a"], "a", gate.promise),
      tools: new ToolRegistry(),
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "picker-busy",
    });
    const session = new TuiSession(client, {
      projection: false,
      catalog: { list: async () => [] },
      openThread: () => Promise.reject(new Error("locked")),
    });
    try {
      const submitted = session.submit("go");
      await until(() => session.view().running);
      await expect(session.resume(threadId("thread-picker-other"))).resolves.toBe(false);
      expect(session.view().notice).toEqual({ text: "Interrupt the Turn before resuming another Thread", tone: "warning" });
      await expect(session.openPicker()).resolves.toBeUndefined();
      expect(session.view().picker).toBeNull();

      gate.release();
      await submitted;

      await expect(session.resume(threadId("thread-picker-other"))).resolves.toBe(false);
      expect(session.view().notice).toEqual({ text: "Could not open that Thread", tone: "danger" });
      expect(session.threadId).toBe("thread-picker-busy");
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports when Thread listing is unavailable", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      await session.openPicker();
      expect(session.view().picker).toBeNull();
      expect(session.view().notice).toEqual({ text: "Thread listing is unavailable", tone: "warning" });
      await expect(session.resume(threadId("thread-any"))).resolves.toBe(false);
      expect(session.view().notice).toEqual({ text: "Resuming is unavailable", tone: "warning" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens and closes the read-only /mcp panel snapshot", async () => {
    const client = await openClient(tempRoot());
    const mcpServers: readonly TuiMcpServerSummary[] = [
      { name: "files", status: "connected", toolCount: 2, readOnly: true, authStatus: "none" },
      { name: "remote", status: "failed", errorCode: "mcp_auth_required", toolCount: 0, readOnly: false, authStatus: "needs-login" },
    ];
    const session = new TuiSession(client, { projection: false, mcpServers });
    try {
      expect(session.view().mcpPanel).toBeNull();
      session.openMcpPanel();
      expect(session.view().mcpPanel).toEqual(mcpServers);
      session.closeMcpPanel();
      expect(session.view().mcpPanel).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens an empty /mcp panel when no server snapshot was supplied", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      session.openMcpPanel();
      expect(session.view().mcpPanel).toEqual([]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("tracks /mcp login from awaiting-browser to done and surfaces the URL", async () => {
    const client = await openClient(tempRoot());
    const gate = deferred();
    const session = new TuiSession(client, {
      projection: false,
      loginMcp: async (_server, onUrl) => {
        onUrl("https://auth.example/authorize?state=abc");
        await gate.promise;
        return { ok: true };
      },
    });
    try {
      expect(session.view().mcpLogin).toBeNull();
      const running = session.loginMcp("remote");
      await until(() => session.view().mcpLogin?.phase === "awaiting-browser");
      expect(session.view().mcpLogin).toEqual({ server: "remote", phase: "awaiting-browser" });
      expect(session.view().notice?.text).toContain("https://auth.example/authorize");
      gate.release();
      await running;
      expect(session.view().mcpLogin).toEqual({ server: "remote", phase: "done" });
      expect(session.view().notice).toEqual({ text: "MCP remote authenticated", tone: "success" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports a failed /mcp login with its code", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, {
      projection: false,
      loginMcp: async () => ({ ok: false, code: "mcp_oauth_failed (mcp_login_denied)" }),
    });
    try {
      await session.loginMcp("remote");
      expect(session.view().mcpLogin).toEqual({ server: "remote", phase: "failed", code: "mcp_oauth_failed (mcp_login_denied)" });
      expect(session.view().notice).toEqual({ text: "MCP login failed: mcp_oauth_failed (mcp_login_denied)", tone: "danger" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports when /mcp login is unavailable", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      await session.loginMcp("remote");
      expect(session.view().mcpLogin).toBeNull();
      expect(session.view().notice).toEqual({ text: "MCP login is unavailable", tone: "warning" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens the /skill picker, moves and confirms a skill name", async () => {
    const client = await openClient(tempRoot());
    const skills = [
      { name: "pdf", description: "Read PDF files" },
      { name: "xlsx", description: "Edit spreadsheets" },
    ];
    const session = new TuiSession(client, { projection: false, skills });
    try {
      expect(session.view().skillPicker).toBeNull();
      expect(session.openSkillPicker()).toBe(true);
      expect(session.view().skillPicker).toEqual({ items: skills, index: 0 });
      expect(session.moveSkillPicker(1)).toBe(true);
      expect(session.view().skillPicker?.index).toBe(1);
      expect(session.confirmSkillPicker()).toBe("xlsx");
      expect(session.view().skillPicker).toBeNull();
      // Confirming with no picker open yields no name.
      expect(session.confirmSkillPicker()).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens an empty /skill picker and closes it without confirming", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.openSkillPicker()).toBe(true);
      expect(session.view().skillPicker).toEqual({ items: [], index: 0 });
      expect(session.moveSkillPicker(1)).toBe(false);
      expect(session.confirmSkillPicker()).toBeNull();
      session.closeSkillPicker();
      expect(session.view().skillPicker).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens an empty /commands picker when no command runtime is configured", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.view().commandPicker).toBeNull();
      expect(session.openCommandPicker()).toBe(true);
      expect(session.view().commandPicker).toEqual({ items: [], index: 0 });
      expect(session.moveCommandPicker(1)).toBe(false);
      expect(session.confirmCommandPicker()).toBeNull();
      session.closeCommandPicker();
      expect(session.view().commandPicker).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens the /rule panel sorted by file name and closes it", async () => {
    const client = await openClient(tempRoot());
    const rules = [{ name: "b.md" }, { name: "a.md" }];
    const session = new TuiSession(client, { projection: false, rules });
    try {
      expect(session.view().rulePanel).toBeNull();
      session.openRulePanel();
      expect(session.view().rulePanel).toEqual([{ name: "a.md" }, { name: "b.md" }]);
      session.closeRulePanel();
      expect(session.view().rulePanel).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens an empty /rule panel when no rules were supplied", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      session.openRulePanel();
      expect(session.view().rulePanel).toEqual([]);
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
      expect(session.view().notice).toEqual({ text: "A Turn is already running", tone: "warning" });
      await first;
      expect(session.view().entries.filter((entry) => entry.kind === "user").map((entry) => entry.text)).toEqual(["first"]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("derives estimated context usage from the configured window", async () => {
    const client = await AgentClient.open({
      stateRoot: tempRoot(),
      threadId: threadId("thread-tui-usage"),
      workspaceRoot: tempRoot(),
      provider: createScriptedChatProvider(),
      tools: new ToolRegistry(),
      contextBudget: {
        estimator: new HeuristicTokenEstimator(),
        contextWindowTokens: 128_000,
        reserveOutputTokens: 8_192,
        compactAtRatio: 0.8,
      },
      modelName: "scripted-chat",
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "tui-usage",
    });
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.view().usage).toMatchObject({
        modelName: "scripted-chat",
        estimatedTokens: null,
        availableTokens: 119_808,
        compactAtRatio: 0.8,
        compaction: null,
      });

      await session.submit("hi");
      const usage = session.view().usage;
      expect(usage.availableTokens).toBe(119_808);
      expect(typeof usage.estimatedTokens).toBe("number");
      expect(usage.estimatedTokens ?? 0).toBeGreaterThan(0);
      expect(usage.compaction).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("coalesces stream deltas into a single repaint", async () => {
    const gate = deferred();
    const provider = gatedTextProvider(["H", "e", "l", "l", "o"], "Hello", gate.promise);
    const client = await AgentClient.open({
      stateRoot: tempRoot(),
      threadId: threadId("thread-tui-coalesce"),
      workspaceRoot: tempRoot(),
      provider,
      tools: new ToolRegistry(),
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "tui-coalesce",
    });
    const scheduled: Array<() => void> = [];
    let notifications = 0;
    const scheduler: TuiDeltaScheduler = {
      schedule(flush) {
        scheduled.push(flush);
      },
      cancel() {
        scheduled.length = 0;
      },
    };
    const session = new TuiSession(client, { projection: false, deltaScheduler: scheduler });
    session.onChange(() => (notifications += 1));
    try {
      const submitted = session.submit("hi");
      await until(() => session.view().entries.some((entry) => entry.pending === true && entry.text === "Hello"));

      // Five deltas, one pending frame: durable notifications cancel the timer,
      // so at most one flush is queued at any time.
      expect(scheduled).toHaveLength(1);
      const flushes = scheduled.splice(0);
      const before = notifications;
      for (const flush of flushes) flush();
      expect(notifications).toBe(before + 1);

      gate.release();
      await submitted;
      expect(session.view().entries.filter((entry) => entry.pending === true)).toEqual([]);
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("TuiSession image attachments", () => {
  function imageProvider(requests: ModelRequest[]): ModelProvider {
    return {
      id: "scripted",
      async resolveModel() {
        return { ...streamedModel, model: "tui-image", capabilities: { ...streamedModel.capabilities, imageInput: true } };
      },
      sample(input: ModelRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(input);
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "response.started", responseId: "response-image", requestId: "request-image" } satisfies ModelStreamEvent;
            yield { type: "output_text.done", providerItemId: "text-image", text: "described" } satisfies ModelStreamEvent;
            yield { type: "response.completed", responseId: "response-image" } satisfies ModelStreamEvent;
          },
        };
      },
    };
  }

  async function openImageSession(
    stateRoot: string,
    readImages?: (paths: readonly string[]) => readonly { readonly content: Uint8Array }[],
    readClipboardImage?: () => Promise<ClipboardImageOutcome>,
    initialImagePaths?: readonly string[],
  ) {
    const requests: ModelRequest[] = [];
    const client = await AgentClient.open({
      stateRoot,
      threadId: threadId("thread-tui-image"),
      workspaceRoot: stateRoot,
      provider: imageProvider(requests),
      tools: new ToolRegistry(),
      modelName: "tui-image",
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "tui-image",
    });
    const session = new TuiSession(client, {
      projection: false,
      ...(readImages ? { readImages } : {}),
      ...(readClipboardImage ? { readClipboardImage } : {}),
      ...(initialImagePaths ? { initialImagePaths } : {}),
    });
    return { session, requests };
  }

  it("attaches, forwards and then clears bounded image bytes", async () => {
    const env = await openImageSession(tempRoot(), (paths) => paths.map((file) => ({
      content: file.endsWith(".png") ? new Uint8Array(PNG_IMAGE) : new Uint8Array(JPEG_IMAGE),
    })));
    try {
      expect(env.session.attachImages(["images/one.png", "images/two.jpg"])).toBe(true);
      expect(env.session.view().attachments).toEqual(["one.png", "two.jpg"]);

      await env.session.submit("Describe both.");

      expect(env.requests).toHaveLength(1);
      const user = env.requests[0]!.input.find((item) => item.type === "user_message");
      if (user?.type !== "user_message") throw new Error("missing user message");
      expect(user.text).toBe("Describe both.");
      expect(user.images?.map((image) => image.base64)).toEqual([PNG_IMAGE.toString("base64"), JPEG_IMAGE.toString("base64")]);
      expect(env.session.view().attachments).toEqual([]);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("supports an image-only Turn and detaching without sending", async () => {
    const env = await openImageSession(tempRoot(), () => [{ content: new Uint8Array(PNG_IMAGE) }]);
    try {
      expect(env.session.attachImages(["one.png"])).toBe(true);
      await env.session.submit("");
      const user = env.requests[0]!.input.find((item) => item.type === "user_message");
      expect(user?.type === "user_message" ? user.text : null).toBe("");
      expect(env.session.view().attachments).toEqual([]);

      expect(env.session.attachImages(["one.png"])).toBe(true);
      env.session.detachImages();
      expect(env.session.view().attachments).toEqual([]);
      expect(env.requests).toHaveLength(1);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("refuses attachments when the model cannot accept images", async () => {
    const stateRoot = tempRoot();
    const client = await openClient(stateRoot, "thread-tui-text-only");
    const session = new TuiSession(client, { projection: false, readImages: () => [{ content: new Uint8Array(PNG_IMAGE) }] });
    try {
      expect(session.attachImages(["one.png"])).toBe(false);
      expect(session.view().attachments).toEqual([]);
      expect(session.view().notice).toEqual({ text: "The selected model does not accept images", tone: "warning" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("keeps the previous set when a new attachment cannot be read", async () => {
    let fail = false;
    const env = await openImageSession(tempRoot(), () => {
      if (fail) throw new ImageFileError("image_file_unreadable");
      return [{ content: new Uint8Array(PNG_IMAGE) }];
    });
    try {
      expect(env.session.attachImages(["one.png"])).toBe(true);
      fail = true;
      expect(env.session.attachImages(["missing.png"])).toBe(false);
      expect(env.session.view().attachments).toEqual(["one.png"]);
      expect(env.session.view().notice).toEqual({ text: "Image could not be read", tone: "danger" });
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("pastes a clipboard image as an [Image #N] attachment and forwards it", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }));
    try {
      const placeholder = await env.session.pasteImage();
      expect(placeholder).toBe("[Image #1]");
      expect(env.session.view().attachments).toEqual(["[Image #1]"]);

      await env.session.submit("What is this?");
      const user = env.requests[0]!.input.find((item) => item.type === "user_message");
      if (user?.type !== "user_message") throw new Error("missing user message");
      expect(user.text).toBe("What is this?");
      expect(user.images?.map((image) => image.base64)).toEqual([PNG_IMAGE.toString("base64")]);
      expect(env.session.view().attachments).toEqual([]);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("numbers pasted images in paste order and leaves the set intact when synced against every placeholder", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }));
    try {
      expect(await env.session.pasteImage()).toBe("[Image #1]");
      expect(await env.session.pasteImage()).toBe("[Image #2]");
      expect(env.session.view().attachments).toEqual(["[Image #1]", "[Image #2]"]);
      expect(env.session.syncImagePlaceholders([1, 2]).size).toBe(0);
      expect(env.session.view().attachments).toEqual(["[Image #1]", "[Image #2]"]);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("strips attached placeholders from the submitted prompt while keeping the images", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }));
    try {
      expect(await env.session.pasteImage()).toBe("[Image #1]");
      await env.session.submit("describe [Image #1] closely");

      const user = env.requests[0]!.input.find((item) => item.type === "user_message");
      if (user?.type !== "user_message") throw new Error("missing user message");
      expect(user.text).toBe("describe closely");
      expect(user.images?.map((image) => image.base64)).toEqual([PNG_IMAGE.toString("base64")]);
      expect(env.session.inputHistoryEntries()).toEqual(["describe closely"]);
      expect(env.session.view().attachments).toEqual([]);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("treats a placeholder-only prompt as an image-only Turn", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }));
    try {
      const placeholder = await env.session.pasteImage();
      expect(placeholder).toBe("[Image #1]");
      await env.session.submit(placeholder!);
      const user = env.requests[0]!.input.find((item) => item.type === "user_message");
      if (user?.type !== "user_message") throw new Error("missing user message");
      expect(user.text).toBe("");
      expect(user.images?.map((image) => image.base64)).toEqual([PNG_IMAGE.toString("base64")]);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("drops a clipboard image whose placeholder disappeared and renumbers the survivors", async () => {
    let calls = 0;
    const env = await openImageSession(tempRoot(), undefined, async () => {
      calls += 1;
      return { status: "ok", content: new Uint8Array(calls === 1 ? PNG_IMAGE : JPEG_IMAGE) };
    });
    try {
      expect(await env.session.pasteImage()).toBe("[Image #1]");
      expect(await env.session.pasteImage()).toBe("[Image #2]");

      const renumber = env.session.syncImagePlaceholders([2]);
      expect([...renumber.entries()]).toEqual([[2, 1]]);
      expect(env.session.view().attachments).toEqual(["[Image #1]"]);

      await env.session.submit("second [Image #1]");
      const user = env.requests[0]!.input.find((item) => item.type === "user_message");
      if (user?.type !== "user_message") throw new Error("missing user message");
      expect(user.text).toBe("second");
      expect(user.images?.map((image) => image.base64)).toEqual([JPEG_IMAGE.toString("base64")]);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("drops every clipboard image once no placeholder remains", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }));
    try {
      await env.session.pasteImage();
      env.session.syncImagePlaceholders([]);
      expect(env.session.view().attachments).toEqual([]);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("reports no_image without attaching anything", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "no_image" }));
    try {
      await env.session.pasteImage();
      expect(env.session.view().attachments).toEqual([]);
      expect(env.session.view().notice).toEqual({ text: "No image on the clipboard", tone: "warning" });
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("reports which command to install when the clipboard command is missing", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "no_command", program: "xclip" }));
    try {
      await env.session.pasteImage();
      expect(env.session.view().notice).toEqual({ text: "Install xclip to paste images from the clipboard", tone: "warning" });
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("reports an unsupported platform notice", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "unsupported_platform", platform: "win32" }));
    try {
      await env.session.pasteImage();
      expect(env.session.view().notice).toEqual({ text: "Clipboard image paste is not supported on this platform", tone: "warning" });
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("refuses to paste when the model cannot accept images", async () => {
    const stateRoot = tempRoot();
    const client = await openClient(stateRoot, "thread-tui-paste-text-only");
    const session = new TuiSession(client, {
      projection: false,
      readClipboardImage: async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }),
    });
    try {
      expect(await session.pasteImage()).toBeNull();
      expect(session.view().attachments).toEqual([]);
      expect(session.view().notice).toEqual({ text: "The selected model does not accept images", tone: "warning" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("rejects a clipboard image that fails structure validation", async () => {
    const env = await openImageSession(tempRoot(), undefined, async () => ({ status: "ok", content: new Uint8Array([1, 2, 3]) }));
    try {
      await env.session.pasteImage();
      expect(env.session.view().attachments).toEqual([]);
      expect(env.session.view().notice).toEqual({ text: "Only static PNG, JPEG or WebP images are supported", tone: "danger" });
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("refuses to paste past the per-Turn image count", async () => {
    const env = await openImageSession(
      tempRoot(),
      (paths) => paths.map(() => ({ content: new Uint8Array(PNG_IMAGE) })),
      async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }),
    );
    try {
      expect(env.session.attachImages(["a.png", "b.png", "c.png", "d.png"])).toBe(true);
      expect(await env.session.pasteImage()).toBeNull();
      expect(env.session.view().attachments).toEqual(["a.png", "b.png", "c.png", "d.png"]);
      expect(env.session.view().notice).toEqual({ text: "At most 4 images per Turn", tone: "warning" });
    } finally {
      await env.session.close();
    }
  }, 30_000);

  describe("pasted image file paths", () => {
    it("parses absolute, relative, quoted, file:// and multi-line image paths", () => {
      expect(parsePastedImagePaths("/tmp/shot.png")).toEqual(["/tmp/shot.png"]);
      expect(parsePastedImagePaths("./a.png")).toEqual(["./a.png"]);
      expect(parsePastedImagePaths("images/a.jpg")).toEqual(["images/a.jpg"]);
      expect(parsePastedImagePaths("'/tmp/my shot.png'\r\n\"/tmp/b.WEBP\"\n")).toEqual(["/tmp/my shot.png", "/tmp/b.WEBP"]);
      const shotPath = path.resolve("shots", "my shot.png");
      expect(parsePastedImagePaths(pathToFileURL(shotPath).href)).toEqual([shotPath]);
      // A POSIX-style file URL has no drive letter on Windows; it maps to the
      // root of the current drive rather than staying an unusable file:// token.
      const posixFileUrlPath = process.platform === "win32"
        ? path.win32.normalize("/tmp/shot.png")
        : "/tmp/shot.png";
      expect(parsePastedImagePaths("file:///tmp/shot.png")).toEqual([posixFileUrlPath]);
      expect(parsePastedImagePaths("   \n  ")).toBeNull();
      expect(parsePastedImagePaths("describe /tmp/shot.png")).toBeNull();
      expect(parsePastedImagePaths("look at this\n/tmp/shot.png")).toBeNull();
      expect(parsePastedImagePaths("/tmp/notes.txt")).toBeNull();
      expect(parsePastedImagePaths("plain text")).toBeNull();
    });

    it("attaches a single pasted absolute path without inserting the path text", async () => {
      const seen: string[][] = [];
      const env = await openImageSession(tempRoot(), (paths) => {
        seen.push([...paths]);
        return paths.map(() => ({ content: new Uint8Array(PNG_IMAGE) }));
      });
      try {
        expect(env.session.pasteImagePaths("/Users/me/shot.png")).toBe(true);
        expect(seen).toEqual([["/Users/me/shot.png"]]);
        expect(env.session.view().attachments).toEqual(["shot.png"]);
        expect(env.session.view().notice).toEqual({ text: "Attached 1 image", tone: "success" });

        await env.session.submit("What is this?");
        const user = env.requests[0]!.input.find((item) => item.type === "user_message");
        if (user?.type !== "user_message") throw new Error("missing user message");
        expect(user.text).toBe("What is this?");
        expect(user.images?.map((image) => image.base64)).toEqual([PNG_IMAGE.toString("base64")]);
      } finally {
        await env.session.close();
      }
    }, 30_000);

    it("attaches relative, quoted and multi-line paths as one set", async () => {
      const seen: string[][] = [];
      const env = await openImageSession(tempRoot(), (paths) => {
        seen.push([...paths]);
        return paths.map((file) => ({
          content: new Uint8Array(file.endsWith(".jpg") ? JPEG_IMAGE : PNG_IMAGE),
        }));
      });
      try {
        expect(env.session.pasteImagePaths("./a.png\n\"/tmp/my shot.jpg\"\n")).toBe(true);
        expect(seen).toEqual([[
          "./a.png",
          "/tmp/my shot.jpg",
        ]]);
        expect(env.session.view().attachments).toEqual(["a.png", "my shot.jpg"]);
        expect(env.session.view().notice).toEqual({ text: "Attached 2 images", tone: "success" });
      } finally {
        await env.session.close();
      }
    }, 30_000);

    it("never calls the reader or shows a notice for ordinary text pastes", async () => {
      let calls = 0;
      const env = await openImageSession(tempRoot(), () => {
        calls += 1;
        return [{ content: new Uint8Array(PNG_IMAGE) }];
      });
      try {
        for (const text of ["hello world", "see /tmp/shot.png", "notes\n/tmp/shot.png", "/tmp/notes.txt"]) {
          expect(env.session.pasteImagePaths(text)).toBe(false);
        }
        expect(calls).toBe(0);
        expect(env.session.view().attachments).toEqual([]);
        expect(env.session.view().notice).toBeNull();
      } finally {
        await env.session.close();
      }
    }, 30_000);

    it("reports unreadable, non-image and oversized pasted paths without attaching", async () => {
      let mode: "missing" | "not-image" | "too-large" = "missing";
      const env = await openImageSession(tempRoot(), () => {
        if (mode === "missing") throw new ImageFileError("image_file_unreadable");
        if (mode === "too-large") throw new ImageFileError("image_file_too_large");
        throw new ModelProviderError("Image input validation failed", {
          kind: "output_validation",
          code: "unsupported_image_format",
          requestId: null,
        });
      });
      try {
        expect(env.session.pasteImagePaths("/tmp/missing.png")).toBe(true);
        expect(env.session.view().attachments).toEqual([]);
        expect(env.session.view().notice).toEqual({ text: "Image could not be read", tone: "danger" });

        mode = "not-image";
        expect(env.session.pasteImagePaths("/tmp/fake.png")).toBe(true);
        expect(env.session.view().notice).toEqual({ text: "Only static PNG, JPEG or WebP images are supported", tone: "danger" });

        mode = "too-large";
        expect(env.session.pasteImagePaths("/tmp/huge.png")).toBe(true);
        expect(env.session.view().notice).toEqual({ text: "Images exceed the per-Turn size limit", tone: "danger" });
      } finally {
        await env.session.close();
      }
    }, 30_000);

    it("enforces the per-Turn image count across existing and pasted attachments", async () => {
      let calls = 0;
      const env = await openImageSession(tempRoot(), (paths) => {
        calls += 1;
        return paths.map(() => ({ content: new Uint8Array(PNG_IMAGE) }));
      });
      try {
        expect(env.session.attachImages(["a.png", "b.png", "c.png"])).toBe(true);
        expect(env.session.pasteImagePaths("d.png\ne.png")).toBe(true);
        expect(calls).toBe(1);
        expect(env.session.view().attachments).toEqual(["a.png", "b.png", "c.png"]);
        expect(env.session.view().notice).toEqual({ text: "At most 4 images per Turn", tone: "warning" });

        expect(env.session.pasteImagePaths("d.png")).toBe(true);
        expect(env.session.view().attachments).toEqual(["a.png", "b.png", "c.png", "d.png"]);
      } finally {
        await env.session.close();
      }
    }, 30_000);

    it("refuses pasted paths when the selected model cannot accept images", async () => {
      const stateRoot = tempRoot();
      const client = await openClient(stateRoot, "thread-tui-paste-path-text-only");
      const session = new TuiSession(client, {
        projection: false,
        readImages: () => [{ content: new Uint8Array(PNG_IMAGE) }],
      });
      try {
        expect(session.pasteImagePaths("/tmp/shot.png")).toBe(true);
        expect(session.view().attachments).toEqual([]);
        expect(session.view().notice).toEqual({ text: "The selected model does not accept images", tone: "warning" });
      } finally {
        await session.close();
      }
    }, 30_000);
  });

  it("seeds startup images as initial attachments and forwards them", async () => {
    const seen: (readonly string[])[] = [];
    const env = await openImageSession(
      tempRoot(),
      (paths) => {
        seen.push([...paths]);
        return paths.map((file) => ({
          content: new Uint8Array(file.endsWith(".png") ? PNG_IMAGE : JPEG_IMAGE),
        }));
      },
      undefined,
      ["images/one.png", "images/two.jpg"],
    );
    try {
      expect(seen).toEqual([["images/one.png", "images/two.jpg"]]);
      expect(env.session.view().attachments).toEqual(["one.png", "two.jpg"]);

      await env.session.submit("Describe startup images.");
      const user = env.requests[0]!.input.find((item) => item.type === "user_message");
      if (user?.type !== "user_message") throw new Error("missing user message");
      expect(user.text).toBe("Describe startup images.");
      expect(user.images?.map((image) => image.base64)).toEqual([PNG_IMAGE.toString("base64"), JPEG_IMAGE.toString("base64")]);
      expect(env.session.view().attachments).toEqual([]);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("combines startup images with /attach and pasted images, and /detach clears them", async () => {
    const seen: (readonly string[])[] = [];
    const env = await openImageSession(
      tempRoot(),
      (paths) => {
        seen.push([...paths]);
        return paths.map((file) => ({
          content: new Uint8Array(file.endsWith(".png") ? PNG_IMAGE : JPEG_IMAGE),
        }));
      },
      async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }),
      ["images/one.png"],
    );
    try {
      expect(env.session.view().attachments).toEqual(["one.png"]);

      expect(env.session.attachImages(["images/two.jpg"])).toBe(true);
      expect(seen.at(-1)).toEqual(["images/one.png", "images/two.jpg"]);
      expect(env.session.view().attachments).toEqual(["one.png", "two.jpg"]);

      await env.session.pasteImage();
      expect(env.session.view().attachments).toEqual(["one.png", "two.jpg", "[Image #1]"]);

      env.session.detachImages();
      expect(env.session.view().attachments).toEqual([]);
      await env.session.submit("");
      expect(env.requests).toHaveLength(0);
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("enforces startup image count, byte and format limits through the reader seam", async () => {
    const tooMany = await openImageSession(
      tempRoot(),
      (paths) => paths.map(() => ({ content: new Uint8Array(PNG_IMAGE) })),
      undefined,
      ["a.png", "b.png", "c.png", "d.png", "e.png"],
    );
    try {
      expect(tooMany.session.view().attachments).toEqual([]);
      expect(tooMany.session.view().notice).toEqual({ text: "At most 4 images per Turn", tone: "danger" });
    } finally {
      await tooMany.session.close();
    }

    const oversized = await openImageSession(
      tempRoot(),
      () => [{ content: new Uint8Array(PNG_IMAGE.length + imageInputLimits.maxImageBytes) }],
      undefined,
      ["huge.png"],
    );
    try {
      expect(oversized.session.view().attachments).toEqual([]);
      expect(oversized.session.view().notice).toEqual({ text: "Images exceed the per-Turn size limit", tone: "danger" });
    } finally {
      await oversized.session.close();
    }

    const invalid = await openImageSession(
      tempRoot(),
      () => [{ content: new Uint8Array([1, 2, 3]) }],
      undefined,
      ["fake.png"],
    );
    try {
      expect(invalid.session.view().attachments).toEqual([]);
      expect(invalid.session.view().notice).toEqual({ text: "Only static PNG, JPEG or WebP images are supported", tone: "danger" });
    } finally {
      await invalid.session.close();
    }
  }, 30_000);

  it("counts startup images against the per-Turn limit for /attach and clipboard paste", async () => {
    const files = ["a.png", "b.png", "c.png", "d.png"];
    const env = await openImageSession(
      tempRoot(),
      (paths) => paths.map(() => ({ content: new Uint8Array(PNG_IMAGE) })),
      async () => ({ status: "ok", content: new Uint8Array(PNG_IMAGE) }),
      files,
    );
    try {
      expect(env.session.view().attachments).toEqual(files);
      expect(env.session.attachImages(["e.png"])).toBe(false);
      expect(env.session.view().attachments).toEqual(files);
      expect(env.session.view().notice).toEqual({ text: "At most 4 images per Turn", tone: "danger" });

      await env.session.pasteImage();
      expect(env.session.view().attachments).toEqual(files);
      expect(env.session.view().notice).toEqual({ text: "At most 4 images per Turn", tone: "warning" });
    } finally {
      await env.session.close();
    }
  }, 30_000);

  it("refuses startup attachments when the model cannot accept images", async () => {
    const stateRoot = tempRoot();
    const client = await openClient(stateRoot, "thread-tui-startup-text-only");
    const session = new TuiSession(client, {
      projection: false,
      readImages: () => [{ content: new Uint8Array(PNG_IMAGE) }],
      initialImagePaths: ["one.png"],
    });
    try {
      expect(session.view().attachments).toEqual([]);
      expect(session.view().notice).toEqual({ text: "The selected model does not accept images", tone: "warning" });
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("TuiSession model switching", () => {
  const models = {
    current: { provider: "scripted", id: "scripted-chat" },
    options: [
      { provider: "scripted", id: "scripted-chat", kind: "openai-responses", available: true, note: null },
      { provider: "gateway", id: "chat-model", kind: "openai-chat", available: true, note: "no images" },
      { provider: "locked", id: "paid-model", kind: "openai-chat", available: false, note: null },
    ],
  } as const;

  it("opens the picker on the current model and switches on confirm", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, models });
    try {
      expect(session.openModelPicker()).toBe(true);
      expect(session.view().modelPicker).toMatchObject({ index: 0 });
      session.moveModelPicker(1);
      expect(session.confirmModelPicker()).toBe(true);
      expect(session.view().model).toEqual({ provider: "gateway", id: "chat-model" });
      expect(session.view().modelPicker).toBeNull();
      expect(session.view().notice).toEqual({ text: "Success: model gateway / chat-model", tone: "success" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("passes the selected model to the next Turn only", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, models });
    const runTurn = vi.spyOn(client, "runTurn");
    try {
      await session.submit("before");
      expect(runTurn).toHaveBeenLastCalledWith("before", {});

      expect(session.applyModelCommand("/model @gateway chat-model")).toBe(true);
      await session.submit("after");
      expect(runTurn).toHaveBeenLastCalledWith("after", {
        configOverrides: { model: { provider: "gateway", id: "chat-model" } },
      });
    } finally {
      runTurn.mockRestore();
      await session.close();
    }
  }, 30_000);

  it("refuses unknown models and rows without a credential", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, models });
    try {
      expect(session.applyModelCommand("/model nope")).toBe(true);
      expect(session.view().notice?.text).toContain("Unknown model");
      expect(session.view().model).toEqual(models.current);

      session.openModelPicker();
      session.moveModelPicker(2);
      expect(session.confirmModelPicker()).toBe(false);
      expect(session.view().notice).toEqual({ text: "locked has no credential configured", tone: "danger" });
      expect(session.view().model).toEqual(models.current);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("matches /model and /provider by their exact first word", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, models });
    try {
      for (const text of ["/modelfoo", "/modelfoo bar", "/models", "/providerx", "/provider2 a", "/Model gpt", "/mod"]) {
        expect(session.applyModelCommand(text), text).toBe(false);
      }
      expect(session.view().notice).toBeNull();
      expect(session.view().model).toEqual(models.current);

      expect(session.applyModelCommand("/provider")).toBe(true);
      expect(session.view().notice?.text).toContain("gateway");
      expect(session.applyModelCommand("/provider extra")).toBe(true);
      expect(session.view().notice).toEqual({ text: "Usage: /provider", tone: "warning" });
      expect(session.applyModelCommand("  /model  ")).toBe(true);
      expect(session.view().modelPicker).not.toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("shows a notice on request", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, models });
    try {
      session.notify("hello there");
      expect(session.view().notice).toEqual({ text: "hello there", tone: "warning" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("persists a picker switch once and keeps the success notice", async () => {
    const client = await openClient(tempRoot());
    const persistModel = vi.fn(() => ({ ok: true as const }));
    const session = new TuiSession(client, { projection: false, models, persistModel });
    try {
      expect(session.openModelPicker()).toBe(true);
      session.moveModelPicker(1);
      expect(session.confirmModelPicker()).toBe(true);
      expect(persistModel).toHaveBeenCalledTimes(1);
      expect(persistModel).toHaveBeenCalledWith({ provider: "gateway", id: "chat-model" });
      expect(session.view().model).toEqual({ provider: "gateway", id: "chat-model" });
      expect(session.view().notice).toEqual({ text: "Success: model gateway / chat-model", tone: "success" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("persists both /model command forms and skips non-switching paths", async () => {
    const client = await openClient(tempRoot());
    const persistModel = vi.fn(() => ({ ok: true as const }));
    const session = new TuiSession(client, { projection: false, models, persistModel });
    try {
      expect(session.applyModelCommand("/model")).toBe(true);
      expect(session.applyModelCommand("/provider")).toBe(true);
      expect(session.applyModelCommand("/model nope")).toBe(true);
      expect(session.applyModelCommand("/model @locked paid-model")).toBe(true);
      expect(session.applyModelCommand("/model @gateway")).toBe(true);
      expect(persistModel).not.toHaveBeenCalled();

      expect(session.applyModelCommand("/model @gateway chat-model")).toBe(true);
      expect(persistModel).toHaveBeenCalledTimes(1);
      expect(persistModel).toHaveBeenLastCalledWith({ provider: "gateway", id: "chat-model" });

      expect(session.applyModelCommand("/model chat-model")).toBe(true);
      expect(persistModel).toHaveBeenCalledTimes(2);
      expect(persistModel).toHaveBeenLastCalledWith({ provider: "gateway", id: "chat-model" });
      expect(session.view().model).toEqual({ provider: "gateway", id: "chat-model" });

      expect(session.openModelPicker()).toBe(true);
      session.moveModelPicker(2);
      expect(session.confirmModelPicker()).toBe(false);
      expect(persistModel).toHaveBeenCalledTimes(2);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("still switches and warns with a fixed code when persistence fails", async () => {
    const client = await openClient(tempRoot());
    const persistModel = vi.fn(() => ({ ok: false as const, code: "model_persist_write_failed" }));
    const session = new TuiSession(client, { projection: false, models, persistModel });
    try {
      expect(session.applyModelCommand("/model @gateway chat-model")).toBe(true);
      expect(session.view().model).toEqual({ provider: "gateway", id: "chat-model" });
      expect(session.view().notice).toEqual({
        text: "Success: model gateway / chat-model (not saved: model_persist_write_failed)",
        tone: "warning",
      });

      expect(session.openModelPicker()).toBe(true);
      expect(session.confirmModelPicker()).toBe(true);
      expect(session.view().model).toEqual({ provider: "gateway", id: "chat-model" });
      expect(session.view().notice?.tone).toBe("warning");
      expect(persistModel).toHaveBeenCalledTimes(2);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("sanitizes persistence errors and never lets a throwing callback break the switch", async () => {
    const client = await openClient(tempRoot());
    const leaky = vi.fn(() => ({ ok: false as const, code: "/home/secret/config.jsonc" }));
    const leakySession = new TuiSession(client, { projection: false, models, persistModel: leaky });
    try {
      expect(leakySession.applyModelCommand("/model @gateway chat-model")).toBe(true);
      expect(leakySession.view().model).toEqual({ provider: "gateway", id: "chat-model" });
      expect(leakySession.view().notice).toEqual({
        text: "Success: model gateway / chat-model (not saved: model_persist_failed)",
        tone: "warning",
      });
    } finally {
      await leakySession.close();
    }
    const throwing = vi.fn(() => { throw new Error("/home/secret/config.jsonc"); });
    const throwingSession = new TuiSession(client, { projection: false, models, persistModel: throwing });
    try {
      throwingSession.openModelPicker();
      throwingSession.moveModelPicker(1);
      expect(throwingSession.confirmModelPicker()).toBe(true);
      expect(throwingSession.view().model).toEqual({ provider: "gateway", id: "chat-model" });
      expect(throwingSession.view().notice).toEqual({
        text: "Success: model gateway / chat-model (not saved: model_persist_failed)",
        tone: "warning",
      });
    } finally {
      await throwingSession.close();
    }
  }, 30_000);

  it("treats non-command text as a prompt", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, models });
    try {
      expect(session.applyModelCommand("hello /model")).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("TuiSession browse mode", () => {
  it("defaults tool entries to folded and remembers expansion in session memory", async () => {
    const session = await openToolSession(tempRoot(), ["a.txt"]);
    try {
      await session.submit("read a.txt");

      const entries = session.view().entries;
      const call = entries.find((entry) => entry.kind === "tool_call");
      expect(entries.map((entry) => entry.kind)).toEqual(["user", "tool_call", "agent"]);
      expect(call?.title).toBe("read_file");
      expect(call?.outputLines).toEqual(["content of a.txt"]);
      // Folded by default: the view leaves the entry unexpanded.
      expect(call?.expanded).toBeUndefined();

      expect(session.toggleToolFocus()).toBe(true);
      expect(session.view().toolFocus).toEqual({ active: true, id: entries[0]!.id });

      // Enter only folds tool_call entries; text entries are inert.
      expect(session.toggleFocusedTool()).toBe(false);
      expect(session.moveToolFocus(1)).toBe(true);
      expect(session.view().toolFocus).toEqual({ active: true, id: call!.id });

      expect(session.toggleFocusedTool()).toBe(true);
      expect(session.view().entries.find((entry) => entry.kind === "tool_call")?.expanded).toBe(true);
      // Expansion survives further view() renders (same in-memory session).
      expect(session.view().entries.find((entry) => entry.kind === "tool_call")?.expanded).toBe(true);

      session.closeToolFocus();
      expect(session.view().toolFocus).toEqual({ active: false, id: null });
      // Leaving focus keeps the expansion.
      expect(session.view().entries.find((entry) => entry.kind === "tool_call")?.expanded).toBe(true);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("moves focus cyclically across all entry kinds", async () => {
    const session = await openToolSession(tempRoot(), ["a.txt", "b.txt"]);
    try {
      await session.submit("read both");

      const ids = session.view().entries.map((entry) => entry.id);
      expect(session.view().entries.map((entry) => entry.kind)).toEqual(["user", "tool_call", "tool_call", "agent"]);

      expect(session.toggleToolFocus()).toBe(true);
      expect(session.view().toolFocus.id).toBe(ids[0]);

      expect(session.moveToolFocus(1)).toBe(true);
      expect(session.view().toolFocus.id).toBe(ids[1]);

      expect(session.moveToolFocus(1)).toBe(true);
      expect(session.view().toolFocus.id).toBe(ids[2]);

      expect(session.moveToolFocus(1)).toBe(true);
      expect(session.view().toolFocus.id).toBe(ids[3]);

      // Wrap forward to the first.
      expect(session.moveToolFocus(1)).toBe(true);
      expect(session.view().toolFocus.id).toBe(ids[0]);

      // Wrap backward to the last.
      expect(session.moveToolFocus(-1)).toBe(true);
      expect(session.view().toolFocus.id).toBe(ids[3]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("refuses focus while a Turn is running or when a modal is open", async () => {
    const gate = deferred();
    const client = await AgentClient.open({
      stateRoot: tempRoot(),
      threadId: threadId("thread-tui-focus-busy"),
      workspaceRoot: tempRoot(),
      provider: gatedTextProvider(["a"], "a", gate.promise),
      tools: new ToolRegistry(),
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "focus-busy",
    });
    const session = new TuiSession(client, { projection: false });
    try {
      const submitted = session.submit("go");
      await until(() => session.view().running);
      expect(session.toggleToolFocus()).toBe(false);
      expect(session.view().toolFocus.active).toBe(false);
      gate.release();
      await submitted;

      // A modal (the /mcp panel) blocks focus even when idle.
      session.openMcpPanel();
      expect(session.toggleToolFocus()).toBe(false);
      expect(session.view().toolFocus.active).toBe(false);
      session.closeMcpPanel();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("enters browse mode for text-only transcripts and refuses an empty one", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.toggleToolFocus()).toBe(false);
      expect(session.view().toolFocus).toEqual({ active: false, id: null });
      await session.submit("hi");
      const entries = session.view().entries;
      expect(entries.some((entry) => entry.kind === "tool_call")).toBe(false);
      expect(session.toggleToolFocus()).toBe(true);
      expect(session.view().toolFocus).toEqual({ active: true, id: entries[0]!.id });
      expect(entries[0]?.kind).toBe("user");
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("TuiSession browse copy and link actions", () => {
  const browseEntries: readonly TuiEntry[] = [
    { id: "u1", kind: "user", title: "user", text: "hello https://user.example/1" },
    { id: "r1", kind: "reasoning", title: "reasoning", text: "thinking about https://reason.example/2" },
    { id: "a1", kind: "agent", title: "agent", text: "see [docs](https://agent.example/first) and https://agent.example/second" },
    {
      id: "t1",
      kind: "tool_call",
      title: "read_file",
      text: "",
      summary: "a.txt",
      details: ["+ line https://tool.example/detail"],
      outputLines: ["https://tool.example/output"],
    },
  ];

  async function openBrowseSession(
    entries: readonly TuiEntry[],
    seams: Pick<TuiSessionOptions, "writeClipboard" | "openUrl"> = {},
  ): Promise<TuiSession> {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false, ...seams });
    const originalView = session.view.bind(session);
    vi.spyOn(session, "view").mockImplementation(() => ({ ...originalView(), entries }));
    return session;
  }

  it("enters on the first entry, moves across every kind, and folds only tool calls", async () => {
    const session = await openBrowseSession(browseEntries);
    try {
      expect(session.toggleToolFocus()).toBe(true);
      expect(session.view().toolFocus).toEqual({ active: true, id: "u1" });
      expect(session.toggleFocusedTool()).toBe(false);

      expect(session.moveToolFocus(1)).toBe(true);
      expect(session.view().toolFocus.id).toBe("r1");
      expect(session.toggleFocusedTool()).toBe(false);

      expect(session.moveToolFocus(1)).toBe(true);
      expect(session.view().toolFocus.id).toBe("a1");
      expect(session.toggleFocusedTool()).toBe(false);

      expect(session.moveToolFocus(1)).toBe(true);
      expect(session.view().toolFocus.id).toBe("t1");
      expect(session.toggleFocusedTool()).toBe(true);
      expect(session.toggleFocusedTool()).toBe(true);

      session.closeToolFocus();
      expect(session.view().toolFocus).toEqual({ active: false, id: null });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("copies the focused entry plain text through the injected clipboard seam", async () => {
    const writes: string[] = [];
    const session = await openBrowseSession(browseEntries, {
      writeClipboard: async (text) => {
        writes.push(text);
        return { status: "ok" };
      },
    });
    try {
      expect(session.toggleToolFocus()).toBe(true);

      expect(await session.copyFocusedEntry()).toBe(true);
      expect(writes).toEqual(["hello https://user.example/1"]);
      expect(session.view().notice).toEqual({ text: "Copied entry to clipboard", tone: "success" });

      expect(session.moveToolFocus(2)).toBe(true); // agent
      expect(await session.copyFocusedEntry()).toBe(true);
      expect(writes[1]).toBe("see [docs](https://agent.example/first) and https://agent.example/second");

      expect(session.moveToolFocus(1)).toBe(true); // tool_call
      expect(await session.copyFocusedEntry()).toBe(true);
      expect(writes[2]).toBe("read_file a.txt\n+ line https://tool.example/detail\nhttps://tool.example/output");
    } finally {
      await session.close();
    }
  }, 30_000);

  it("copies complete long messages, tool diffs and tool output", async () => {
    const longMessage = `START\n${"m".repeat(9_000)}\nEND`;
    const diffLines = Array.from({ length: 12 }, (_, index) => `+ line-${index} ${"d".repeat(180)}`);
    const outputLines = Array.from({ length: 20 }, (_, index) => `out-${index} ${"o".repeat(120)}`);
    const entries: readonly TuiEntry[] = [
      { id: "a-long", kind: "agent", title: "agent", text: longMessage },
      {
        id: "t-full",
        kind: "tool_call",
        title: "apply_patch",
        text: "",
        summary: "6 files (+48 -48)",
        details: ["src/file-0.ts (+8 -8)", ...diffLines],
        outputLines,
      },
    ];
    const writes: string[] = [];
    const session = await openBrowseSession(entries, {
      writeClipboard: async (text) => {
        writes.push(text);
        return { status: "ok" };
      },
    });
    try {
      expect(session.toggleToolFocus()).toBe(true);
      expect(await session.copyFocusedEntry()).toBe(true);
      expect(writes[0]).toBe(longMessage);

      expect(session.moveToolFocus(1)).toBe(true);
      expect(await session.copyFocusedEntry()).toBe(true);
      const toolText = ["apply_patch 6 files (+48 -48)", "src/file-0.ts (+8 -8)", ...diffLines, ...outputLines].join("\n");
      expect(writes[1]).toBe(toolText);

      expect(await session.copyConversation()).toBe(true);
      expect(writes[2]).toBe(`${longMessage}\n\n${toolText}`);
      expect(writes[2]!.startsWith("START\n")).toBe(true);
      expect(writes[2]!.endsWith(`out-19 ${"o".repeat(120)}`)).toBe(true);
      expect(writes[2]!.includes("…")).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("copies the whole conversation plain text with Shift+Y", async () => {
    const writes: string[] = [];
    const session = await openBrowseSession(browseEntries, {
      writeClipboard: async (text) => {
        writes.push(text);
        return { status: "ok" };
      },
    });
    try {
      expect(session.toggleToolFocus()).toBe(true);
      expect(await session.copyConversation()).toBe(true);
      expect(writes).toEqual([
        [
          "hello https://user.example/1",
          "thinking about https://reason.example/2",
          "see [docs](https://agent.example/first) and https://agent.example/second",
          "read_file a.txt\n+ line https://tool.example/detail\nhttps://tool.example/output",
        ].join("\n\n"),
      ]);
      expect(session.view().notice).toEqual({ text: "Copied conversation to clipboard", tone: "success" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("opens the first http(s) link in the focused entry", async () => {
    const opened: string[] = [];
    const session = await openBrowseSession(browseEntries, {
      openUrl: async (url) => {
        opened.push(url);
        return { status: "ok" };
      },
    });
    try {
      expect(session.toggleToolFocus()).toBe(true);
      expect(await session.openFocusedEntryLink()).toBe(true);
      expect(opened).toEqual(["https://user.example/1"]);
      expect(session.view().notice).toEqual({ text: "Opened link in browser", tone: "success" });

      expect(session.moveToolFocus(2)).toBe(true); // agent: markdown link comes before bare URL
      expect(await session.openFocusedEntryLink()).toBe(true);
      expect(opened[1]).toBe("https://agent.example/first");

      expect(session.moveToolFocus(1)).toBe(true); // tool_call: detail link comes before output link
      expect(await session.openFocusedEntryLink()).toBe(true);
      expect(opened[2]).toBe("https://tool.example/detail");
    } finally {
      await session.close();
    }
  }, 30_000);

  it("copies the first http(s) link in the focused entry", async () => {
    const writes: string[] = [];
    const session = await openBrowseSession(browseEntries, {
      writeClipboard: async (text) => {
        writes.push(text);
        return { status: "ok" };
      },
    });
    try {
      expect(session.toggleToolFocus()).toBe(true);
      expect(session.moveToolFocus(2)).toBe(true); // agent
      expect(await session.copyFocusedEntryLink()).toBe(true);
      expect(writes).toEqual(["https://agent.example/first"]);
      expect(session.view().notice).toEqual({ text: "Copied link to clipboard", tone: "success" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports no link for entries without an http(s) link and ignores non-http schemes", async () => {
    const write = vi.fn(async (): Promise<ClipboardWriteOutcome> => ({ status: "ok" }));
    const open = vi.fn(async (): Promise<UrlOpenOutcome> => ({ status: "ok" }));
    const session = await openBrowseSession([
      { id: "u1", kind: "user", title: "user", text: "javascript:alert(1) file:///etc/passwd" },
    ], { writeClipboard: write, openUrl: open });
    try {
      expect(session.toggleToolFocus()).toBe(true);
      expect(await session.openFocusedEntryLink()).toBe(false);
      expect(session.view().notice).toEqual({ text: "No link in this entry", tone: "warning" });
      expect(open).not.toHaveBeenCalled();

      expect(await session.copyFocusedEntryLink()).toBe(false);
      expect(session.view().notice).toEqual({ text: "No link in this entry", tone: "warning" });
      expect(write).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports clipboard and opener failure outcomes through notices", async () => {
    let clipOutcome: ClipboardWriteOutcome | Error = { status: "failed" };
    let openOutcome: UrlOpenOutcome | Error = { status: "failed" };
    const session = await openBrowseSession(browseEntries, {
      writeClipboard: async () => {
        if (clipOutcome instanceof Error) throw clipOutcome;
        return clipOutcome;
      },
      openUrl: async () => {
        if (openOutcome instanceof Error) throw openOutcome;
        return openOutcome;
      },
    });
    try {
      expect(session.toggleToolFocus()).toBe(true);

      expect(await session.copyFocusedEntry()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Clipboard could not be written", tone: "danger" });

      clipOutcome = { status: "no_command", program: "pbcopy" };
      expect(await session.copyFocusedEntry()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Install pbcopy to copy to the clipboard", tone: "warning" });

      clipOutcome = { status: "unsupported_platform", platform: "aix" };
      expect(await session.copyFocusedEntry()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Clipboard copy is not supported on this platform", tone: "warning" });

      clipOutcome = new Error("boom");
      expect(await session.copyFocusedEntry()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Clipboard could not be written", tone: "danger" });

      expect(await session.openFocusedEntryLink()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Link could not be opened", tone: "danger" });

      openOutcome = { status: "no_command", program: "open" };
      expect(await session.openFocusedEntryLink()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Install open to open links", tone: "warning" });

      openOutcome = { status: "invalid_scheme" };
      expect(await session.openFocusedEntryLink()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Only http and https links can be opened", tone: "danger" });

      openOutcome = { status: "unsupported_platform", platform: "aix" };
      expect(await session.openFocusedEntryLink()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Opening links is not supported on this platform", tone: "warning" });

      openOutcome = new Error("boom");
      expect(await session.openFocusedEntryLink()).toBe(false);
      expect(session.view().notice).toEqual({ text: "Link could not be opened", tone: "danger" });
    } finally {
      await session.close();
    }
  }, 30_000);

  it("does nothing outside browse mode", async () => {
    const write = vi.fn(async (): Promise<ClipboardWriteOutcome> => ({ status: "ok" }));
    const open = vi.fn(async (): Promise<UrlOpenOutcome> => ({ status: "ok" }));
    const session = await openBrowseSession(browseEntries, { writeClipboard: write, openUrl: open });
    try {
      expect(await session.copyFocusedEntry()).toBe(false);
      expect(await session.copyConversation()).toBe(false);
      expect(await session.openFocusedEntryLink()).toBe(false);
      expect(await session.copyFocusedEntryLink()).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(session.view().notice).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("TuiSession transcript scroll", () => {
  it("scrolls the offset up and clamps at follow-the-newest", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.view().scrollOffset).toBe(0);
      session.scrollTranscript(3);
      expect(session.view().scrollOffset).toBe(3);
      session.scrollTranscript(1);
      expect(session.view().scrollOffset).toBe(4);
      // A negative delta that overshoots clamps back to following the newest.
      session.scrollTranscript(-10);
      expect(session.view().scrollOffset).toBe(0);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("resets the scroll offset when a new Turn is submitted", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      session.scrollTranscript(4);
      expect(session.view().scrollOffset).toBe(4);
      await session.submit("hi");
      expect(session.view().scrollOffset).toBe(0);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("jumps to the newest entry from any scrolled position", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      session.scrollTranscript(9);
      expect(session.view().scrollOffset).toBe(9);
      session.jumpToBottom();
      expect(session.view().scrollOffset).toBe(0);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("seeds scrollSpeed from options and defaults to 3", async () => {
    const client = await openClient(tempRoot());
    const seeded = new TuiSession(client, { projection: false, scrollSpeed: 7 });
    const plain = new TuiSession(client, { projection: false });
    try {
      expect(seeded.view().scrollSpeed).toBe(7);
      expect(plain.view().scrollSpeed).toBe(defaultScrollSpeed);
    } finally {
      await seeded.close();
      await plain.close();
    }
  }, 30_000);

  it("applies /scroll-speed, reports the value, and refuses invalid input", async () => {
    const client = await openClient(tempRoot());
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.applyScrollSpeed("/scroll-speed")).toBe(true);
      expect(session.view().notice?.text).toContain("3");

      expect(session.applyScrollSpeed("/scroll-speed 12")).toBe(true);
      expect(session.view().scrollSpeed).toBe(12);
      expect(session.view().notice?.text).toContain("12");

      expect(session.applyScrollSpeed("/scroll-speed nope")).toBe(true);
      expect(session.view().scrollSpeed).toBe(12);
      expect(session.view().notice?.text).toContain("whole number");

      expect(session.applyScrollSpeed("/scroll-speed 0")).toBe(true);
      expect(session.view().scrollSpeed).toBe(12);

      expect(session.applyScrollSpeed("/scroll-speed 1001")).toBe(true);
      expect(session.view().scrollSpeed).toBe(12);

      // Not a scroll-speed command.
      expect(session.applyScrollSpeed("/model")).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("parseScrollSpeed", () => {
  it("parses an in-bounds integer", () => {
    expect(parseScrollSpeed("3")).toBe(3);
    expect(parseScrollSpeed(" 10 ")).toBe(10);
    expect(parseScrollSpeed("1000")).toBe(1000);
  });

  it("rejects non-numeric and out-of-range values", () => {
    expect(parseScrollSpeed("")).toBeNull();
    expect(parseScrollSpeed("abc")).toBeNull();
    expect(parseScrollSpeed("3.5")).toBeNull();
    expect(parseScrollSpeed("-1")).toBeNull();
    expect(parseScrollSpeed("0")).toBeNull();
    expect(parseScrollSpeed("1001")).toBeNull();
    expect(parseScrollSpeed("1e3")).toBeNull();
  });
});

describe("TuiSession stream partial preservation", () => {
  it("keeps the complete prefix and tail of a partial that grows past 8000 characters", async () => {
    // Streaming partials must never be truncated by the display layer: both the
    // original prefix and the newest content stay available while streaming.
    const head = "HEAD-SENTINEL" + "H".repeat(8_000);
    const tail = "TAIL-SENTINEL";
    const gate = deferred();
    const provider = gatedTextProvider([head, tail], `${head}${tail}`, gate.promise);
    const client = await AgentClient.open({
      stateRoot: tempRoot(),
      threadId: threadId("thread-tui-partial-cap"),
      workspaceRoot: tempRoot(),
      provider,
      tools: new ToolRegistry(),
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "tui-partial-cap",
    });
    const session = new TuiSession(client, { projection: false });
    try {
      const submitted = session.submit("go");
      await until(() => session.view().entries.some((entry) => entry.pending === true && entry.text.includes("TAIL-SENTINEL")));

      const partial = session.view().entries.find((entry) => entry.pending === true);
      expect(partial).toBeDefined();
      expect(partial!.text).toBe(`${head}${tail}`);
      expect(partial!.text.startsWith("HEAD-SENTINEL")).toBe(true);
      expect(partial!.text.endsWith("TAIL-SENTINEL")).toBe(true);
      expect(partial!.text.startsWith("…")).toBe(false);

      gate.release();
      await submitted;
      const committed = session.view().entries.find((entry) => entry.pending !== true && entry.kind === "agent");
      expect(committed?.text).toBe(`${head}${tail}`);
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("TuiSession clipboard copy", () => {
  it("writes through the injected clipboard seam and reports each outcome via notice", async () => {
    const client = await openClient(tempRoot(), "thread-tui-copy");
    let outcome: ClipboardWriteOutcome = { status: "ok" };
    const writes: string[] = [];
    const session = new TuiSession(client, {
      projection: false,
      writeClipboard: async (text) => {
        writes.push(text);
        return outcome;
      },
    });
    try {
      await expect(session.copyText("hello")).resolves.toEqual({ status: "ok" });
      expect(writes).toEqual(["hello"]);
      expect(session.view().notice).toEqual({ text: "Copied to clipboard", tone: "success" });

      outcome = { status: "no_command", program: "xclip" };
      await expect(session.copyText("hello")).resolves.toEqual({ status: "no_command", program: "xclip" });
      expect(session.view().notice).toEqual({ text: "Install xclip to copy to the clipboard", tone: "warning" });

      outcome = { status: "unsupported_platform", platform: "freebsd" };
      await expect(session.copyText("hello")).resolves.toEqual({ status: "unsupported_platform", platform: "freebsd" });
      expect(session.view().notice).toEqual({ text: "Clipboard copy is not supported on this platform", tone: "warning" });

      outcome = { status: "failed" };
      await expect(session.copyText("hello")).resolves.toEqual({ status: "failed" });
      expect(session.view().notice).toEqual({ text: "Clipboard could not be written", tone: "danger" });

      expect(writes).toEqual(["hello", "hello", "hello", "hello"]);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("skips empty text without touching the clipboard or changing the notice", async () => {
    const client = await openClient(tempRoot(), "thread-tui-copy-empty");
    let calls = 0;
    const session = new TuiSession(client, {
      projection: false,
      writeClipboard: async () => {
        calls += 1;
        return { status: "ok" };
      },
    });
    try {
      await expect(session.copyText("")).resolves.toBeNull();
      expect(calls).toBe(0);
      expect(session.view().notice).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports a failed notice when the clipboard writer rejects", async () => {
    const client = await openClient(tempRoot(), "thread-tui-copy-throw");
    const session = new TuiSession(client, {
      projection: false,
      writeClipboard: async () => {
        throw new Error("unexpected");
      },
    });
    try {
      await expect(session.copyText("hello")).resolves.toEqual({ status: "failed" });
      expect(session.view().notice).toEqual({ text: "Clipboard could not be written", tone: "danger" });
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("TuiSession input history", () => {
  it("records accepted non-empty submissions, ignores blank text, and persists across reloads", async () => {
    const root = tempRoot();
    const historyPath = path.join(root, "tui-input-history.json");
    const client = await openClient(root, "thread-tui-history");
    const session = new TuiSession(client, { projection: false, inputHistoryPath: historyPath });
    try {
      await session.submit("  first prompt  ");
      await session.submit("   ");
      await session.submit("second prompt");
      expect(session.inputHistoryEntries()).toEqual(["first prompt", "second prompt"]);
      expect(JSON.parse(readFileSync(historyPath, "utf8")) as unknown).toEqual({
        version: 1,
        entries: ["first prompt", "second prompt"],
      });
    } finally {
      await session.close();
    }

    const reloadedClient = await openClient(root, "thread-tui-history-reload");
    const reloaded = new TuiSession(reloadedClient, { projection: false, inputHistoryPath: historyPath });
    try {
      expect(reloaded.inputHistoryEntries()).toEqual(["first prompt", "second prompt"]);
      expect(reloaded.historyPrevious("draft")).toBe("second prompt");
    } finally {
      await reloaded.close();
    }
  }, 30_000);

  it("navigates from newest to oldest and restores the saved draft past the newest", async () => {
    const client = await openClient(tempRoot(), "thread-tui-history-nav");
    const store = new InputHistoryStore();
    store.record("one");
    store.record("two");
    store.record("three");
    const session = new TuiSession(client, { projection: false, inputHistory: store });
    try {
      expect(session.historyNext()).toBeNull();
      expect(session.historyPrevious("draft")).toBe("three");
      expect(session.historyPrevious("ignored")).toBe("two");
      expect(session.historyPrevious("ignored")).toBe("one");
      expect(session.historyPrevious("ignored")).toBe("one");
      expect(session.historyNext()).toBe("two");
      expect(session.historyNext()).toBe("three");
      expect(session.historyNext()).toBe("draft");
      expect(session.historyNext()).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("resets browsing state after an accepted submit and records the new entry", async () => {
    const client = await openClient(tempRoot(), "thread-tui-history-reset");
    const store = new InputHistoryStore();
    store.record("one");
    const session = new TuiSession(client, { projection: false, inputHistory: store });
    try {
      expect(session.historyPrevious("draft")).toBe("one");
      await session.submit("two");
      expect(session.inputHistoryEntries()).toEqual(["one", "two"]);
      expect(session.historyNext()).toBeNull();
      expect(session.historyPrevious("draft2")).toBe("two");
    } finally {
      await session.close();
    }
  }, 30_000);

  it("keeps history empty without entering browsing when the store has no entries", async () => {
    const client = await openClient(tempRoot(), "thread-tui-history-empty");
    const session = new TuiSession(client, { projection: false });
    try {
      expect(session.historyPrevious("draft")).toBeNull();
      expect(session.historyNext()).toBeNull();
      expect(session.inputHistoryEntries()).toEqual([]);
    } finally {
      await session.close();
    }
  }, 30_000);
});

describe("TuiSession update check and /update", () => {
  it("surfaces only an available update from the async startup check and repaints", async () => {
    const client = await openClient(tempRoot(), "thread-update-available");
    let release!: (result: UpdateCheckResult) => void;
    const seen: UpdateCheckOptions[] = [];
    const session = new TuiSession(client, {
      projection: false,
      currentVersion: "1.0.0",
      stateDir: "/tmp/nexora-update-state",
      updateChecker: (options) => {
        seen.push(options);
        return new Promise<UpdateCheckResult>((resolve) => { release = resolve; });
      },
    });
    try {
      const changes: number[] = [];
      session.onChange(() => changes.push(1));
      expect(session.view().updateAvailable).toBeNull();
      const pending = session.checkForUpdate();
      // The first frame is not blocked: the check is still pending.
      expect(session.view().updateAvailable).toBeNull();
      expect(seen).toEqual([{ currentVersion: "1.0.0", stateDir: "/tmp/nexora-update-state" }]);
      release({
        status: "available",
        currentVersion: "1.0.0",
        latestVersion: "1.2.0",
        tag: "latest",
        installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
      });
      await pending;
      expect(session.view().updateAvailable).toEqual({
        currentVersion: "1.0.0",
        latestVersion: "1.2.0",
        tag: "latest",
        installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
      });
      expect(changes.length).toBeGreaterThan(0);
      expect(session.view().notice).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it.each([
    { name: "up-to-date", result: { status: "up-to-date", currentVersion: "1.0.0", latestVersion: "1.0.0" } as UpdateCheckResult },
    { name: "error", result: { status: "error", currentVersion: "1.0.0", reason: "network_error" } as UpdateCheckResult },
    { name: "disabled", result: { status: "disabled" } as UpdateCheckResult },
  ])("stays silent for a $name check result", async ({ name, result }) => {
    const client = await openClient(tempRoot(), `thread-update-${name}`);
    const session = new TuiSession(client, {
      projection: false,
      currentVersion: "1.0.0",
      updateChecker: async () => result,
    });
    try {
      await session.checkForUpdate();
      expect(session.view().updateAvailable).toBeNull();
      expect(session.view().notice).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("stays silent when the injected checker rejects and does not require stateDir", async () => {
    const client = await openClient(tempRoot(), "thread-update-reject");
    const seen: UpdateCheckOptions[] = [];
    const session = new TuiSession(client, {
      projection: false,
      currentVersion: "1.0.0",
      updateChecker: async (options) => {
        seen.push(options);
        throw new Error("boom");
      },
    });
    try {
      await expect(session.checkForUpdate()).resolves.toBeUndefined();
      expect(seen).toEqual([{ currentVersion: "1.0.0" }]);
      expect(session.view().updateAvailable).toBeNull();
      expect(session.view().notice).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("skips the startup check when tui.updateCheck is false", async () => {
    const client = await openClient(tempRoot(), "thread-update-disabled-config");
    let calls = 0;
    const session = new TuiSession(client, {
      projection: false,
      currentVersion: "1.0.0",
      updateCheck: false,
      updateChecker: async () => {
        calls += 1;
        return { status: "disabled" };
      },
    });
    try {
      await session.checkForUpdate();
      expect(calls).toBe(0);
      expect(session.view().updateAvailable).toBeNull();
      expect(session.view().notice).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("lets the core honor env-based disable flags without touching the network", async () => {
    const previous = process.env["NEXORA_DISABLE_UPDATE_CHECK"];
    process.env["NEXORA_DISABLE_UPDATE_CHECK"] = "1";
    const client = await openClient(tempRoot(), "thread-update-disabled-env");
    let fetched = false;
    const session = new TuiSession(client, {
      projection: false,
      currentVersion: "1.0.0",
      updateChecker: (options) => checkForUpdateService({
        ...options,
        fetchImpl: async () => {
          fetched = true;
          throw new Error("network must not be touched");
        },
      }),
    });
    try {
      await session.checkForUpdate();
      expect(fetched).toBe(false);
      expect(session.view().updateAvailable).toBeNull();
      expect(session.view().notice).toBeNull();
    } finally {
      await session.close();
      if (previous === undefined) delete process.env["NEXORA_DISABLE_UPDATE_CHECK"];
      else process.env["NEXORA_DISABLE_UPDATE_CHECK"] = previous;
    }
  }, 30_000);

  it("runs /update through the injected runner, reports success and clears the prompt", async () => {
    const client = await openClient(tempRoot(), "thread-update-run-success");
    const runnerOptions: RunUpdateOptions[] = [];
    const session = new TuiSession(client, {
      projection: false,
      currentVersion: "1.0.0",
      stateDir: "/tmp/nexora-update-state",
      updateChecker: async () => ({
        status: "available",
        currentVersion: "1.0.0",
        latestVersion: "1.2.0",
        tag: "latest",
        installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
      }),
      updateRunner: async (options) => {
        runnerOptions.push(options);
        return {
          status: "updated",
          currentVersion: "1.0.0",
          latestVersion: "1.2.0",
          tag: "latest",
          installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
          exitCode: 0,
          output: "",
        };
      },
    });
    try {
      await session.checkForUpdate();
      expect(session.view().updateAvailable).not.toBeNull();
      await session.runUpdate();
      expect(runnerOptions).toEqual([{ currentVersion: "1.0.0", stateDir: "/tmp/nexora-update-state" }]);
      expect(session.view().notice).toEqual({
        text: "Updated to 1.2.0 — restart nexora to use it",
        tone: "success",
      });
      expect(session.view().updateAvailable).toBeNull();
    } finally {
      await session.close();
    }
  }, 30_000);

  it("reports up-to-date and failed /update outcomes through the notice line", async () => {
    const cases: Array<{
      readonly name: string;
      readonly runner: (options: RunUpdateOptions) => Promise<RunUpdateResult>;
      readonly expected: string;
      readonly tone: "success" | "warning" | "danger" | "muted";
    }> = [
      {
        name: "up-to-date",
        runner: async () => ({ status: "up-to-date", currentVersion: "1.0.0", latestVersion: "1.0.0" }),
        expected: "Nexora 1.0.0 is already up to date",
        tone: "muted",
      },
      {
        name: "timeout",
        runner: async () => ({ status: "error", currentVersion: "1.0.0", reason: "timeout" }),
        expected: "Update failed: npm install timed out",
        tone: "danger",
      },
      {
        name: "install failure",
        runner: async () => ({ status: "error", currentVersion: "1.0.0", reason: "install_failed", exitCode: 1 }),
        expected: "Update failed: npm install failed",
        tone: "danger",
      },
      {
        name: "registry failure",
        runner: async () => ({ status: "error", currentVersion: "1.0.0", reason: "http_503" }),
        expected: "Update failed: npm registry returned 503",
        tone: "danger",
      },
      {
        name: "runner rejection",
        runner: async () => { throw new Error("unexpected"); },
        expected: "Update failed: npm install failed",
        tone: "danger",
      },
    ];
    for (const entry of cases) {
      const client = await openClient(tempRoot(), `thread-update-${entry.name.replace(/\s+/gu, "-")}`);
      const session = new TuiSession(client, {
        projection: false,
        currentVersion: "1.0.0",
        updateRunner: entry.runner,
      });
      try {
        await session.runUpdate();
        expect(session.view().notice, entry.name).toEqual({ text: entry.expected, tone: entry.tone });
      } finally {
        await session.close();
      }
    }
  }, 30_000);

  it("refuses /update while a Turn is running or when no version is available", async () => {
    const client = await openClient(tempRoot(), "thread-update-busy");
    let calls = 0;
    const session = new TuiSession(client, {
      projection: false,
      currentVersion: "1.0.0",
      updateRunner: async () => {
        calls += 1;
        return { status: "error", currentVersion: "1.0.0", reason: "install_failed" };
      },
    });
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
      await session.runUpdate();
      expect(calls).toBe(0);
      expect(session.view().notice).toEqual({ text: "A Turn is already running", tone: "warning" });
      await first;
    } finally {
      await session.close();
    }

    const noVersionClient = await openClient(tempRoot(), "thread-update-no-version");
    const noVersion = new TuiSession(noVersionClient, {
      projection: false,
      updateRunner: async () => {
        calls += 1;
        return { status: "error", currentVersion: "0.0.0", reason: "install_failed" };
      },
    });
    try {
      await noVersion.runUpdate();
      expect(calls).toBe(0);
      expect(noVersion.view().notice).toEqual({ text: "Updating is unavailable", tone: "warning" });
    } finally {
      await noVersion.close();
    }
  }, 30_000);
});
