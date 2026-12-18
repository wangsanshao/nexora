import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { CliIo } from "../src/cli/run-cli.js";
import { runCli } from "./fixtures/isolated-cli.js";
import { createProductionThreadStorage, openProductionThreadProjection } from "../src/adapters/persistence/production-thread-storage.js";
import { hashCanonicalJson } from "../src/domain/canonical-hash.js";
import { projectionDatabasePath } from "../src/adapters/persistence/state-directory.js";
import { ThreadActor } from "../src/application/actor/thread-actor.js";
import { modelItemId, samplingStepId, threadId, toolCallId, turnId } from "../src/domain/model.js";
import { DeterministicIdSource, FakeClock } from "@nexora-codeworks/testkit";
import { createCaptureMaterial, createStepSnapshotInput, TEST_STEP_SNAPSHOT_LIMITS } from "./fixtures/step-snapshot-fixture.js";
import { createRecordFactory } from "./domain/record-fixture.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "./adapters/persistence/test-state-directory-hooks.js";

const projectionWorkerBuilt = existsSync(new URL("../dist/adapters/persistence/sqlite-projection-worker.js", import.meta.url));

function digest(filePath: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(readFileSync(filePath)).digest("hex")}`;
}

async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function scriptedPatch(relativePath: string, expectedSha256: string, find = "world", replace = "nexora"): string {
  return JSON.stringify({
    name: "apply_patch",
    arguments: {
      changes: [{ relativePath, expectedSha256, find, replace }],
    },
  });
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function createIo(): { io: CliIo; stdout: () => string; stderr: () => string } {
  let stdout = "";
  let stderr = "";

  return {
    io: {
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

describe("runCli", () => {
  it.skipIf(process.platform === "win32")("reopens a completed real CLI journal through a production Actor", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-replay-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-replay-state-"));
    let actor: ThreadActor | undefined;
    try {
      writeFileSync(path.join(root, "prompt.txt"), "canonical content stays private");
      const output = createIo();
      expect(await runCli(["exec", "--workspace", root, "--state-dir", stateRoot, "prompt.txt"], output.io, "0.0.0")).toBe(0);
      const summary = JSON.parse(output.stdout()) as { threadId: string };
      const id = threadId(summary.threadId);
      const storage = createProductionThreadStorage({ threadId: id, stateRoot, ownerLabel: "replay-test" });
      actor = new ThreadActor({
        threadId: id, mailboxCapacity: 8, completedResultCapacity: 8, journal: storage.journal,
        clock: new FakeClock("2026-01-01T00:00:00.000Z"),
        recordIds: new DeterministicIdSource("reopened", 1), internalCommandIds: new DeterministicIdSource("internal", 1),
        stepSnapshotMaterialSource: () => createCaptureMaterial(), stepSnapshotLimits: TEST_STEP_SNAPSHOT_LIMITS,
        maxPendingSteerItems: 2, maxPendingSteerBytes: 128, maxSteerItemBytes: 64,
      });
      await actor.start();
      expect(actor.state()?.turns.at(-1)?.status).toBe("completed");
      expect(actor.state()?.samplingSteps[0]?.snapshot.context.estimatedTokens).toBeGreaterThan(0);
      expect(actor.state()?.modelItems.some((item) => item.type === "tool_output" && item.status === "ok")).toBe(true);
      expect(output.stdout()).not.toContain("canonical content");
    } finally {
      await actor?.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("does not echo malformed JSON, credential values, or oversized inputs", async () => {
    for (const value of ['{"name":"apply_patch","arguments":{"password":"DO_NOT_ECHO"}}', '{"DO_NOT_ECHO":', "DO_NOT_ECHO".repeat(256)]) {
      const output = createIo();
      expect(await runCli(["exec", "--allow-apply-patch", "--scripted-tool-call", value], output.io, "0.0.0")).toBe(2);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).not.toContain("DO_NOT_ECHO");
      expect(output.stderr().length).toBeLessThan(256);
    }
  });

  it.skipIf(process.platform === "win32")("returns failure for missing files without exposing raw tool errors", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-missing-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-missing-state-"));
    try {
      const output = createIo();
      expect(await runCli(["exec", "--workspace", root, "--state-dir", stateRoot, "missing.txt"], output.io, "0.0.0")).toBe(1);
      expect(output.stderr()).not.toContain(" at ");
      expect(output.stdout()).not.toContain("missing.txt");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("enters the TUI when no arguments are provided (degrades to a TTY hint without a TTY)", async () => {
    const output = createIo();

    // Routing through the command table reuses the TUI's own non-TTY fallback,
    // so `nexora` and `nexora tui` behave identically in CI/pipes.
    expect(await runCli([], { ...output.io, stdin: { isTTY: false } as unknown as NodeJS.ReadStream }, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("tui_requires_tty");
    expect(output.stdout()).toBe("");
  });

  it("shows help for --help", async () => {
    const output = createIo();

    expect(await runCli(["--help"], output.io, "0.0.0")).toBe(0);
    expect(output.stdout()).toContain("Nexora Code");
  });

  it("shows help for -h", async () => {
    const output = createIo();

    expect(await runCli(["-h"], output.io, "0.0.0")).toBe(0);
    expect(output.stdout()).toContain("Nexora Code");
  });

  it("shows the package version for --version", async () => {
    const output = createIo();

    expect(await runCli(["--version"], output.io, "1.2.3")).toBe(0);
    expect(output.stdout()).toBe("1.2.3\n");
  });

  it("supports the short version flag", async () => {
    const output = createIo();

    expect(await runCli(["-v"], output.io, "1.2.3")).toBe(0);
    expect(output.stdout()).toBe("1.2.3\n");
  });

  it.skipIf(process.platform === "win32")("runs the side-effect-free fake exec preview", async () => {
    const output = createIo();

    expect(await runCli(["exec", "--fake", "hello"], output.io, "0.0.0")).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({
      protocol: "nexora.public.draft",
      version: 0,
      type: "turn",
      status: "completed",
    });
    expect(output.stdout()).not.toContain("hello");
    expect(output.stderr()).toBe("");
  });

  // Windows has no directory flush primitive (ADR-0031); file fsync and the ACL
  // check still run, and the durability capability stays unverified so real side
  // effects remain blocked.
  it.runIf(process.platform === "win32")("runs the fake exec with Windows ACLs and file-level durability", async () => {
    const output = createIo();

    expect(await runCli(["exec", "--fake", "hello"], output.io, "0.0.0")).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({
      protocol: "nexora.public.draft",
      version: 0,
      type: "turn",
      status: "completed",
    });
    expect(output.stderr()).toBe("");
  }, 120_000);

  it.skipIf(process.platform === "win32")("fails closed when the fake exec thread lock is already held", async () => {
    const previousState = process.env.NEXORA_STATE_DIR;
    const previousThread = process.env.NEXORA_FAKE_THREAD_ID;
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-lock-"));
    process.env.NEXORA_STATE_DIR = stateRoot;
    process.env.NEXORA_FAKE_THREAD_ID = "locked";
    mkdirSync(path.join(stateRoot, "threads", "thread-fake-exec-locked", ".nexora-lock"), {
      recursive: true,
      mode: 0o700,
    });
    const output = createIo();

    try {
      expect(await runCli(["exec", "--fake", "hello"], output.io, "0.0.0")).toBe(1);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).toContain("Thread lock is already held");
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      restoreEnv("NEXORA_FAKE_THREAD_ID", previousThread);
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("projects the completed CLI turn into the state root database", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-projection-state-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const output = createIo();
      expect(await runCli(["exec", "--fake", "hello"], output.io, "0.0.0")).toBe(0);
      const summary = JSON.parse(output.stdout()) as { threadId: string };
      expect(existsSync(projectionDatabasePath(stateRoot))).toBe(true);

      const projection = await openProductionThreadProjection({ stateRoot });
      try {
        const snapshot = await projection.readThread(threadId(summary.threadId));
        expect(snapshot?.watermark).toBeGreaterThan(0);
        expect(snapshot?.state.thread.id).toBe(summary.threadId);
      } finally {
        await projection.close();
      }
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("keeps the journal-only path when the projection is disabled", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-projection-off-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const output = createIo();
      expect(await runCli(["exec", "--fake", "hello"], output.io, "0.0.0", { projection: { enabled: false } })).toBe(0);
      expect(output.stderr()).toBe("");
      expect(existsSync(projectionDatabasePath(stateRoot))).toBe(false);
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("runs the read-only workspace exec preview", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-readonly-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-readonly-state-"));
    writeFileSync(path.join(root, "prompt.txt"), "hello from disk");

    expect(await runCli(["exec", "--workspace", root, "--state-dir", stateRoot, "prompt.txt"], output.io, "0.0.0")).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({
      protocol: "nexora.public.draft",
      version: 0,
      type: "turn",
      status: "completed",
    });
    expect(output.stdout()).not.toContain("hello from disk");
    expect(output.stderr()).toContain("OS isolation: unavailable");
    expect(output.stderr()).toContain("not an OS sandbox");
  });

  it.skipIf(process.platform === "win32")("streams stable jsonl/v1 lines with --jsonl", async () => {
    const output = createIo();

    expect(await runCli(["exec", "--jsonl", "--fake", "hello"], output.io, "0.0.0")).toBe(0);
    const lines = output.stdout().trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(1);
    const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const [index, event] of events.entries()) {
      expect(event.protocol).toBe("nexora.jsonl");
      expect(event.v).toBe(1);
      expect(event.seq).toBe(index + 1);
    }
    expect(events.some((event) => event.type === "turn" && event.status === "queued")).toBe(true);
    expect(events.filter((event) => event.type === "model_item" && event.itemType === "user_message")).toHaveLength(1);
    expect(events.some((event) => event.type === "agent_item" && event.itemType === "agent_message")).toBe(true);
    expect(events.some((event) => event.type === "tool_call" && event.name === "read_file")).toBe(true);
    expect(events.some((event) => event.type === "tool_output" && event.status === "ok")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "result", status: "completed" });
    expect(output.stdout()).not.toContain("hello");
    expect(output.stderr()).toBe("");
  }, 30_000);

  it.skipIf(process.platform === "win32")("keeps --jsonl stdout protocol-only for the readonly preview", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-jsonl-readonly-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-jsonl-readonly-state-"));
    writeFileSync(path.join(root, "prompt.txt"), "hello from disk");

    try {
      expect(await runCli(["exec", "--workspace", root, "--jsonl", "--state-dir", stateRoot, "prompt.txt"], output.io, "0.0.0")).toBe(0);
      const lines = output.stdout().trimEnd().split("\n");
      expect(lines.length).toBeGreaterThan(1);
      for (const [index, line] of lines.entries()) {
        const event = JSON.parse(line) as Record<string, unknown>;
        expect(event.protocol).toBe("nexora.jsonl");
        expect(event.v).toBe(1);
        expect(event.seq).toBe(index + 1);
      }
      expect(output.stdout()).not.toContain("hello from disk");
      expect(output.stderr()).toContain("not an OS sandbox");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("requires a TTY for the interactive surface", async () => {
    const output = createIo();

    expect(await runCli(["tui"], { ...output.io, stdin: { isTTY: false } as unknown as NodeJS.ReadStream }, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("tui_requires_tty");
    expect(output.stdout()).toBe("");
  });

  it("rejects malformed tui options before opening the client", async () => {
    const unknown = createIo();
    expect(await runCli(["tui", "--unknown"], unknown.io, "0.0.0")).toBe(2);
    expect(unknown.stderr()).toContain("Unknown tui option");

    const badThread = createIo();
    expect(await runCli(["tui", "--thread", "bad id"], badThread.io, "0.0.0")).toBe(2);
    expect(badThread.stderr()).toContain("--thread requires a valid Thread ID");
  });

  it("requires stdio for the app-server and rejects unknown options", async () => {
    const withoutStdin = createIo();
    expect(await runCli(["app-server"], withoutStdin.io, "0.0.0")).toBe(2);
    expect(withoutStdin.stderr()).toContain("app_server_requires_stdio");
    expect(withoutStdin.stdout()).toBe("");

    const unknown = createIo();
    expect(await runCli(["app-server", "--unknown"], unknown.io, "0.0.0")).toBe(2);
    expect(unknown.stderr()).toContain("Unknown app-server option");
  });

  it("advertises the app-server in help", async () => {
    const output = createIo();
    expect(await runCli(["--help"], output.io, "0.0.0")).toBe(0);
    expect(output.stdout()).toContain("app-server");
    expect(output.stdout()).toContain("Usage:\n  nexora [options]");
    expect(output.stdout()).toContain("Exit codes (candidate until 1.0):");
    expect(output.stdout()).toContain("130  interrupted by Ctrl+C");
  });

  // Windows state storage fails closed without a verified ACL hook (ADR-0032),
  // so the CLI cannot open a Thread there yet.
  it.skipIf(process.platform === "win32")("serves initialize and shutdown over the CLI app-server stdio", async () => {
    const { PassThrough } = await import("node:stream");
    const output = createIo();
    const stdin = new PassThrough();
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-app-server-"));
    try {
      const running = runCli(
        ["app-server", "--state-dir", stateRoot],
        { ...output.io, stdin: stdin as unknown as NodeJS.ReadStream },
        "0.0.0",
      );
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolRevision: 1 } })}\n`);
      await until(() => output.stdout().includes("nexora.app-server"));
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "shutdown" })}\n`);
      stdin.end();
      await expect(running).resolves.toBe(0);

      const lines = output.stdout().trimEnd().split("\n");
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
      expect(lines[0]).toContain('"nexora.app-server"');
      expect(output.stderr()).toBe("");
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("requires explicit apply_patch opt-in for scripted patch calls", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-denied-"));
    const target = path.join(root, "a.txt");
    writeFileSync(target, "hello\nworld\n");

    expect(await runCli(["exec", "--workspace", root, "--scripted-tool-call", scriptedPatch("a.txt", digest(target))], output.io, "0.0.0")).toBe(2);
    expect(readFileSync(target, "utf8")).toBe("hello\nworld\n");
    expect(output.stderr()).toContain("--scripted-tool-call requires --allow-apply-patch");
  });

  it.skipIf(process.platform === "win32")("runs an explicitly authorized scripted apply_patch call", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-state-"));
    const target = path.join(root, "a.txt");
    writeFileSync(target, "hello\nworld\n");

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--scripted-tool-call",
      scriptedPatch("a.txt", digest(target)),
    ], output.io, "0.0.0")).toBe(1);

    expect(readFileSync(target, "utf8")).toBe("hello\nworld\n");
    expect(JSON.parse(output.stdout())).toMatchObject({ status: "completed" });
    expect(output.stderr()).toContain("production_durability_unverified");
  });

  it.skipIf(process.platform === "win32")("runs an explicitly authorized scripted multi-file apply_patch call", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-multi-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-multi-state-"));
    const first = path.join(root, "a.txt");
    const second = path.join(root, "b.txt");
    writeFileSync(first, "hello\nworld\n");
    writeFileSync(second, "goodbye\nworld\n");
    const toolCall = JSON.stringify({
      name: "apply_patch",
      arguments: {
        changes: [
          { relativePath: "a.txt", expectedSha256: digest(first), find: "world", replace: "nexora" },
          { relativePath: "b.txt", expectedSha256: digest(second), find: "world", replace: "agent" },
        ],
      },
    });

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--scripted-tool-call",
      toolCall,
    ], output.io, "0.0.0")).toBe(1);

    expect(readFileSync(first, "utf8")).toBe("hello\nworld\n");
    expect(readFileSync(second, "utf8")).toBe("goodbye\nworld\n");
    expect(JSON.parse(output.stdout())).toMatchObject({ status: "completed" });
    expect(output.stderr()).toContain("production_durability_unverified");
  });

  it.skipIf(process.platform === "win32")("applies a scripted apply_patch once durability is explicitly accepted", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-accepted-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-accepted-state-"));
    const target = path.join(root, "a.txt");
    writeFileSync(target, "hello\nworld\n");

    const code = await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--accept-process-crash-durability",
      "--accept-metadata-loss",
      "--scripted-tool-call",
      scriptedPatch("a.txt", digest(target)),
    ], output.io, "0.0.0");
    expect(code).toBe(0);

    expect(readFileSync(target, "utf8")).toBe("hello\nnexora\n");
    expect(JSON.parse(output.stdout())).toMatchObject({ status: "completed" });
    expect(output.stderr()).not.toContain("production_durability_unverified");
  });

  it.skipIf(process.platform === "win32")("denies metadata loss without its own acknowledgement", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-metadata-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-metadata-state-"));
    const target = path.join(root, "a.txt");
    writeFileSync(target, "hello\nworld\n");

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--accept-process-crash-durability",
      "--scripted-tool-call",
      scriptedPatch("a.txt", digest(target)),
    ], output.io, "0.0.0")).toBe(1);

    expect(readFileSync(target, "utf8")).toBe("hello\nworld\n");
    expect(output.stderr()).toContain("approval_denied");
  });

  it.skipIf(process.platform === "win32")("does not write when scripted apply_patch preimage mismatches", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-mismatch-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-mismatch-state-"));
    const target = path.join(root, "a.txt");
    writeFileSync(target, "hello\nworld\n");

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--scripted-tool-call",
      scriptedPatch("a.txt", "sha256:0000000000000000000000000000000000000000000000000000000000000000"),
    ], output.io, "0.0.0")).toBe(1);

    expect(readFileSync(target, "utf8")).toBe("hello\nworld\n");
    expect(output.stderr()).toContain("intent_binding_invalid");
  });

  it("does not write outside the workspace for scripted apply_patch", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-escape-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-escape-state-"));
    const outside = path.join(mkdtempSync(path.join(tmpdir(), "nexora-cli-patch-outside-")), "outside.txt");
    writeFileSync(path.join(root, "a.txt"), "hello\nworld\n");
    writeFileSync(outside, "hello\nworld\n");

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--state-dir",
      stateRoot,
      "--allow-apply-patch",
      "--scripted-tool-call",
      scriptedPatch("../outside.txt", digest(outside)),
    ], output.io, "0.0.0")).toBe(1);

    expect(readFileSync(outside, "utf8")).toBe("hello\nworld\n");
  });

  it("does not expose node_exec through scripted CLI calls", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-node-exec-"));

    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--allow-apply-patch",
      "--scripted-tool-call",
      JSON.stringify({ name: "node_exec", arguments: { program: process.execPath, argv: ["--version"] } }),
    ], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("--scripted-tool-call only supports apply_patch");
  });

  it("does not expose node_exec through scripted tool calls even with --allow-node-exec", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-node-exec-flag-"));

    // The flag gates registration, not the scripted-tool-call parser, which stays apply_patch-only.
    expect(await runCli([
      "exec",
      "--workspace",
      root,
      "--allow-node-exec",
      "--scripted-tool-call",
      JSON.stringify({ name: "node_exec", arguments: { program: process.execPath, argv: ["--version"] } }),
    ], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("--scripted-tool-call only supports apply_patch");
  });

  it("accepts --allow-node-exec for a scripted read-only preview without failing closed", async () => {
    const output = createIo();
    const root = mkdtempSync(path.join(tmpdir(), "nexora-cli-node-exec-preview-"));
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-cli-node-exec-preview-state-"));
    writeFileSync(path.join(root, "prompt.txt"), "hello node exec");
    try {
      expect(await runCli(["exec", "--workspace", root, "--state-dir", stateRoot, "--allow-node-exec", "prompt.txt"], output.io, "0.0.0")).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("rejects malformed exec arguments", async () => {
    const output = createIo();

    expect(await runCli(["exec", "--unknown", "hello"], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("Unknown exec option");
  });

  it("rejects unsupported arguments", async () => {
    const output = createIo();

    expect(await runCli(["unknown"], output.io, "0.0.0")).toBe(2);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("Unknown argument");
  });

  it("lists no Threads for a missing state directory", async () => {
    const output = createIo();
    const missing = path.join(mkdtempSync(path.join(tmpdir(), "nexora-thread-missing-")), "state");

    expect(await runCli(["thread", "list", "--state-dir", missing], output.io, "0.0.0")).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({ type: "thread.list", threads: [] });
    expect(output.stderr()).toBe("");
  });

  it("rejects malformed thread commands", async () => {
    const missingShow = createIo();
    expect(await runCli(["thread", "show"], missingShow.io, "0.0.0")).toBe(2);
    expect(missingShow.stderr()).toContain("thread show requires a thread ID");

    const badLimit = createIo();
    expect(await runCli(["thread", "list", "--limit", "0"], badLimit.io, "0.0.0")).toBe(2);
    expect(badLimit.stderr()).toContain("--limit");

    const unknown = createIo();
    expect(await runCli(["thread", "unknown"], unknown.io, "0.0.0")).toBe(2);
    expect(unknown.stderr()).toContain("thread requires list, show, search, resume, archive, delete, export or repair");

    const resumeWithoutId = createIo();
    expect(await runCli(["thread", "resume"], resumeWithoutId.io, "0.0.0")).toBe(2);
    expect(resumeWithoutId.stderr()).toContain("thread resume requires a thread ID");

    const archiveWithoutId = createIo();
    expect(await runCli(["thread", "archive"], archiveWithoutId.io, "0.0.0")).toBe(2);
    expect(archiveWithoutId.stderr()).toContain("thread archive requires a thread ID");

    const deleteWithoutConfirmation = createIo();
    expect(await runCli(["thread", "delete", "thread-1"], deleteWithoutConfirmation.io, "0.0.0")).toBe(2);
    expect(deleteWithoutConfirmation.stderr()).toContain("thread delete requires --yes");

    const deleteWithoutId = createIo();
    expect(await runCli(["thread", "delete", "--yes"], deleteWithoutId.io, "0.0.0")).toBe(2);
    expect(deleteWithoutId.stderr()).toContain("thread delete requires a thread ID");

    const searchWithoutQuery = createIo();
    expect(await runCli(["thread", "search"], searchWithoutQuery.io, "0.0.0")).toBe(2);
    expect(searchWithoutQuery.stderr()).toContain("thread search requires a query");

    const exportWithoutOut = createIo();
    expect(await runCli(["thread", "export", "thread-1"], exportWithoutOut.io, "0.0.0")).toBe(2);
    expect(exportWithoutOut.stderr()).toContain("thread export requires --out");

    const repairListWithId = createIo();
    expect(await runCli(["thread", "repair", "--list", "thread-1"], repairListWithId.io, "0.0.0")).toBe(2);
    expect(repairListWithId.stderr()).toContain("thread repair --list takes no thread ID");
  });

  it("lists and repairs residual thread locks", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-repair-"));
    const dead = spawnSync(process.execPath, ["-e", ""]);
    expect(dead.pid).toBeTypeOf("number");
    const threadName = "repair-target";
    mkdirSync(path.join(stateRoot, "threads"), { mode: 0o700 });
    const threadDir = path.join(stateRoot, "threads", encodeURIComponent(threadName));
    mkdirSync(threadDir, { mode: 0o700 });
    const lockDir = path.join(threadDir, ".nexora-lock");
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({
      schemaVersion: 1,
      threadId: threadName,
      ownerToken: "dead-owner-token",
      ownerLabel: "dead",
      generation: 1,
      pid: dead.pid!,
      acquiredAt: new Date().toISOString(),
    }), { mode: 0o600 });
    try {
      const list = createIo();
      expect(await runCli(["thread", "repair", "--state-dir", stateRoot], list.io, "0.0.0")).toBe(0);
      expect(JSON.parse(list.stdout())).toMatchObject({
        type: "thread.repair.list",
        candidates: [{ threadId: threadName, pid: dead.pid }],
      });

      const repair = createIo();
      expect(await runCli(["thread", "repair", threadName, "--state-dir", stateRoot], repair.io, "0.0.0")).toBe(0);
      const repaired = JSON.parse(repair.stdout());
      expect(repaired).toMatchObject({ type: "thread.repair", status: "repaired", threadId: threadName });
      expect(repaired.archivedLockPath).toContain(".nexora-lock-repair-evidence");
      expect(existsSync(lockDir)).toBe(false);

      const after = createIo();
      expect(await runCli(["thread", "repair", "--state-dir", stateRoot], after.io, "0.0.0")).toBe(0);
      expect(JSON.parse(after.stdout())).toMatchObject({ type: "thread.repair.list", candidates: [] });
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("refuses to repair a lock whose recorded owner process is alive", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-repair-live-"));
    const threadName = "live-target";
    mkdirSync(path.join(stateRoot, "threads"), { mode: 0o700 });
    const threadDir = path.join(stateRoot, "threads", encodeURIComponent(threadName));
    mkdirSync(threadDir, { mode: 0o700 });
    const lockDir = path.join(threadDir, ".nexora-lock");
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({
      schemaVersion: 1,
      threadId: threadName,
      ownerToken: "live-owner-token",
      ownerLabel: "live",
      generation: 1,
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    }), { mode: 0o600 });
    try {
      const repair = createIo();
      expect(await runCli(["thread", "repair", threadName, "--state-dir", stateRoot], repair.io, "0.0.0")).toBe(1);
      expect(repair.stderr()).toContain("thread_lock_held");
      expect(existsSync(lockDir)).toBe(true);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("reports thread_lock_not_held when repairing a thread without a lock", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-repair-none-"));
    const threadName = "no-lock-target";
    mkdirSync(path.join(stateRoot, "threads"), { mode: 0o700 });
    mkdirSync(path.join(stateRoot, "threads", encodeURIComponent(threadName)), { mode: 0o700 });
    try {
      const repair = createIo();
      expect(await runCli(["thread", "repair", threadName, "--state-dir", stateRoot], repair.io, "0.0.0")).toBe(1);
      expect(repair.stderr()).toContain("thread_lock_not_held");
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("lists and shows a projected Thread", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-cli-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;

      const list = createIo();
      expect(await runCli(["thread", "list"], list.io, "0.0.0")).toBe(0);
      expect(JSON.parse(list.stdout())).toMatchObject({
        type: "thread.list",
        threads: [{ threadId: id, lifecycle: "active", watermark: expect.any(Number) }],
      });

      const show = createIo();
      expect(await runCli(["thread", "show", id], show.io, "0.0.0")).toBe(0);
      expect(JSON.parse(show.stdout())).toMatchObject({
        type: "thread",
        thread: { threadId: id, lifecycle: "active" },
        turnCount: 1,
        turnsTruncated: false,
        turns: [{ id: expect.any(String), status: "completed" }],
      });
      expect(show.stderr()).toBe("");
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("rebuilds a deleted projection when showing a Thread", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-rebuild-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;
      for (const suffix of ["", "-wal", "-shm"]) {
        rmSync(`${projectionDatabasePath(stateRoot)}${suffix}`, { force: true });
      }

      const show = createIo();
      expect(await runCli(["thread", "show", id], show.io, "0.0.0")).toBe(0);
      expect(JSON.parse(show.stdout())).toMatchObject({ type: "thread", thread: { threadId: id } });

      const list = createIo();
      expect(await runCli(["thread", "list"], list.io, "0.0.0")).toBe(0);
      expect((JSON.parse(list.stdout()) as { threads: { threadId: string }[] }).threads.map((thread) => thread.threadId)).toEqual([id]);
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("resumes a persisted Thread through the fenced journal", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-resume-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;

      const resume = createIo();
      expect(await runCli(["thread", "resume", id], resume.io, "0.0.0")).toBe(0);
      const resumed = JSON.parse(resume.stdout()) as {
        type: string;
        thread: { threadId: string; watermark: number; lifecycle: string };
        recoveryApplied: boolean;
      };
      expect(resumed).toMatchObject({
        type: "thread.resume",
        thread: { threadId: id, lifecycle: "active" },
        recoveryApplied: false,
      });
      expect(resumed.thread.watermark).toBeGreaterThan(0);
      expect(resume.stderr()).toBe("");
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("recovers an interrupted tool execution on resume", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-recovery-"));
    const id = threadId("thread-recovery");
    const turn = turnId("turn-1");
    const step = samplingStepId("step-1");
    const call = toolCallId("call-1");
    const argumentsValue = { path: "a.txt" };
    const argumentsJson = JSON.stringify(argumentsValue);
    const argumentsHash = hashCanonicalJson(argumentsValue);
    const factory = createRecordFactory({ thread: id });
    const history = [
      factory.record({ type: "thread.created", configRevision: "config-1" }),
      factory.record({ type: "turn.queued", turnId: turn }),
      factory.record({ type: "turn.phaseChanged", turnId: turn, from: "queued", to: "preparing" }),
      factory.record({ type: "turn.phaseChanged", turnId: turn, from: "preparing", to: "sampling" }),
      factory.record({
        type: "samplingStep.started",
        turnId: turn,
        stepId: step,
        ordinal: 1,
        consumedSteerItemIds: [],
        snapshot: createStepSnapshotInput({ stepId: step }),
      }),
      factory.record({
        type: "modelItem.appended",
        item: {
          itemType: "tool_call",
          itemId: modelItemId("call-item-1"),
          threadId: id,
          turnId: turn,
          stepId: step,
          callId: call,
          callIndex: 0,
          name: "read_file",
          argumentsJson,
          argumentsHash,
          providerItemId: "provider-item-1",
          providerCallId: "provider-call-1",
          providerOutputIndex: 0,
        },
      }),
      factory.record({ type: "samplingStep.completed", turnId: turn, stepId: step }),
      factory.record({ type: "turn.phaseChanged", turnId: turn, from: "sampling", to: "executingTools" }),
      factory.record({
        type: "toolExecution.started",
        turnId: turn,
        stepId: step,
        callId: call,
        callIndex: 0,
        name: "read_file",
        toolRevision: "tool-1",
        argumentsHash,
      }),
    ];
    const storage = createProductionThreadStorage({
      threadId: id,
      stateRoot,
      ownerLabel: "seed",
      journalLayout: "legacy-jsonl",
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
      artifactLimits: { minFreeBytes: 0 },
    });
    try {
      for (const record of history) {
        await storage.journal.append(record);
      }
      await storage.journal.barrier({ throughRecordSequence: history.length });
    } finally {
      await storage.journal.close();
    }

    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const resume = createIo();
      expect(await runCli(["thread", "resume", id], resume.io, "0.0.0")).toBe(0);
      const result = JSON.parse(resume.stdout()) as { recoveryApplied: boolean; thread: { watermark: number } };
      expect(result.recoveryApplied).toBe(true);
      expect(result.thread.watermark).toBeGreaterThan(history.length);
      expect(resume.stderr()).toBe("");
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
    }

    const reopened = createProductionThreadStorage({
      threadId: id,
      stateRoot,
      ownerLabel: "verify",
      journalLayout: "legacy-jsonl",
      durabilityHooks: testDurabilityHooks,
      stateDirectoryHooks: testStateDirectoryHooks,
      artifactLimits: { minFreeBytes: 0 },
    });
    try {
      const records = await reopened.journal.readAll();
      const outputs = records.filter(
        (record) => record.payload.type === "modelItem.appended" && record.payload.item.itemType === "tool_output",
      );
      expect(outputs).toHaveLength(1);
      expect(outputs[0]!.payload).toMatchObject({ item: { status: "uncertain" } });
      expect(records.at(-1)?.payload.type).toBe("turn.recoverable");
    } finally {
      await reopened.journal.close();
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("reports a busy Thread when the lock is held", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-busy-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;
      mkdirSync(path.join(stateRoot, "threads", encodeURIComponent(id), ".nexora-lock"), { recursive: true, mode: 0o700 });

      const resume = createIo();
      expect(await runCli(["thread", "resume", id], resume.io, "0.0.0")).toBe(1);
      expect(resume.stdout()).toBe("");
      expect(resume.stderr()).toContain("Thread lock is already held");
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("reports thread_not_found when resuming an unknown Thread", async () => {
    const missing = path.join(mkdtempSync(path.join(tmpdir(), "nexora-thread-resume-missing-")), "state");
    const output = createIo();

    expect(await runCli(["thread", "resume", "thread-does-not-exist", "--state-dir", missing], output.io, "0.0.0")).toBe(1);
    expect(output.stdout()).toBe("");
    expect(output.stderr()).toContain("thread_not_found");
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("archives a persisted Thread and refuses resume afterwards", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-archive-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;

      const archive = createIo();
      expect(await runCli(["thread", "archive", id], archive.io, "0.0.0")).toBe(0);
      expect(JSON.parse(archive.stdout())).toMatchObject({
        type: "thread.archive",
        status: "archived",
        thread: { threadId: id, lifecycle: "archived", archivedAt: expect.any(String) },
      });
      expect(archive.stderr()).toBe("");

      const again = createIo();
      expect(await runCli(["thread", "archive", id], again.io, "0.0.0")).toBe(0);
      expect(JSON.parse(again.stdout())).toMatchObject({ type: "thread.archive", status: "already_archived" });

      const list = createIo();
      expect(await runCli(["thread", "list"], list.io, "0.0.0")).toBe(0);
      expect(JSON.parse(list.stdout())).toMatchObject({
        threads: [{ threadId: id, lifecycle: "archived", archivedAt: expect.any(String) }],
      });

      const resume = createIo();
      expect(await runCli(["thread", "resume", id], resume.io, "0.0.0")).toBe(1);
      expect(resume.stderr()).toContain("thread_archived");
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("deletes a Thread, its journal and its projection", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-delete-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;

      const remove = createIo();
      expect(await runCli(["thread", "delete", id, "--yes"], remove.io, "0.0.0")).toBe(0);
      expect(JSON.parse(remove.stdout())).toMatchObject({
        type: "thread.delete",
        status: "deleted",
        threadId: id,
        resumed: false,
        scanTruncated: false,
      });
      expect(remove.stderr()).toBe("");

      const list = createIo();
      expect(await runCli(["thread", "list"], list.io, "0.0.0")).toBe(0);
      expect(JSON.parse(list.stdout())).toMatchObject({ threads: [] });

      const show = createIo();
      expect(await runCli(["thread", "show", id], show.io, "0.0.0")).toBe(1);
      expect(show.stderr()).toContain("thread_not_found");

      const again = createIo();
      expect(await runCli(["thread", "delete", id, "--yes"], again.io, "0.0.0")).toBe(0);
      expect(JSON.parse(again.stdout())).toMatchObject({ type: "thread.delete", status: "already_deleted" });
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("returns empty search results for a missing state directory", async () => {
    const output = createIo();
    const missing = path.join(mkdtempSync(path.join(tmpdir(), "nexora-search-missing-")), "state");

    expect(await runCli(["thread", "search", "hello", "--state-dir", missing], output.io, "0.0.0")).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({ type: "thread.search", query: "hello", results: [], truncated: false });
    expect(output.stderr()).toBe("");
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("searches a projected Thread by text", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-search-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello searchable world"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;

      const found = createIo();
      expect(await runCli(["thread", "search", "SEARCHABLE"], found.io, "0.0.0")).toBe(0);
      const response = JSON.parse(found.stdout()) as {
        type: string;
        truncated: boolean;
        results: { threadId: string; matches: { snippet: string }[] }[];
      };
      expect(response).toMatchObject({ type: "thread.search", truncated: false });
      expect(response.results[0]?.threadId).toBe(id);
      expect(response.results[0]?.matches[0]?.snippet).toContain("searchable");
      expect(found.stderr()).toBe("");

      const empty = createIo();
      expect(await runCli(["thread", "search", "no-such-term"], empty.io, "0.0.0")).toBe(0);
      expect(JSON.parse(empty.stdout())).toMatchObject({ type: "thread.search", results: [] });
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it("reports an empty gc sweep for a missing state directory", async () => {
    const output = createIo();
    const missing = path.join(mkdtempSync(path.join(tmpdir(), "nexora-gc-missing-")), "state");

    expect(await runCli(["gc", "--dry-run", "--state-dir", missing], output.io, "0.0.0")).toBe(0);
    expect(JSON.parse(output.stdout())).toMatchObject({
      type: "gc",
      dryRun: true,
      threadsDeleted: [],
      projectionRowsReconciled: 0,
      artifactsDeleted: 0,
    });
    expect(output.stderr()).toBe("");
  });

  it("rejects unknown gc options", async () => {
    const output = createIo();
    expect(await runCli(["gc", "--unknown"], output.io, "0.0.0")).toBe(2);
    expect(output.stderr()).toContain("Unknown gc option");
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("runs a dry-run sweep and then deletes expired archived Threads", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-gc-cli-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;
      const archive = createIo();
      expect(await runCli(["thread", "archive", id], archive.io, "0.0.0")).toBe(0);

      const dryRun = createIo();
      expect(await runCli(["gc", "--dry-run"], dryRun.io, "0.0.0")).toBe(0);
      const plan = JSON.parse(dryRun.stdout()) as { dryRun: boolean; threadsDeleted: string[] };
      expect(plan.dryRun).toBe(true);
      expect(plan.threadsDeleted).toContain(id);
      expect(existsSync(path.join(stateRoot, "threads", encodeURIComponent(id)))).toBe(true);

      const sweep = createIo();
      expect(await runCli(["gc"], sweep.io, "0.0.0")).toBe(0);
      const report = JSON.parse(sweep.stdout()) as { threadsDeleted: string[]; truncated: boolean };
      expect(report.threadsDeleted).toContain(id);
      expect(report.truncated).toBe(false);
      expect(existsSync(path.join(stateRoot, "threads", encodeURIComponent(id)))).toBe(false);

      const list = createIo();
      expect(await runCli(["thread", "list"], list.io, "0.0.0")).toBe(0);
      expect(JSON.parse(list.stdout())).toMatchObject({ threads: [] });
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("exports a Thread snapshot with a manifest", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-export-"));
    const outPath = path.join(mkdtempSync(path.join(tmpdir(), "nexora-thread-export-out-")), "snapshot");
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;

      const exported = createIo();
      expect(await runCli(["thread", "export", id, "--out", outPath], exported.io, "0.0.0")).toBe(0);
      expect(JSON.parse(exported.stdout())).toMatchObject({
        type: "thread.export",
        status: "exported",
        threadId: id,
        out: outPath,
        canonical: true,
        filteredRecords: 0,
        artifactCount: 0,
      });
      expect(exported.stderr()).toBe("");
      expect(existsSync(path.join(outPath, "records.jsonl"))).toBe(true);
      const manifest = JSON.parse(readFileSync(path.join(outPath, "manifest.json"), "utf8"));
      expect(manifest).toMatchObject({ protocol: "nexora.export", version: 1, threadId: id, canonical: true });

      const again = createIo();
      expect(await runCli(["thread", "export", id, "--out", outPath], again.io, "0.0.0")).toBe(1);
      expect(again.stderr()).toContain("Export target already exists");
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
      rmSync(outPath, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("reports thread_not_found when exporting an unknown Thread", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-export-missing-"));
    try {
      const output = createIo();
      expect(await runCli([
        "thread",
        "export",
        "thread-does-not-exist",
        "--out",
        path.join(stateRoot, "out"),
        "--state-dir",
        stateRoot,
      ], output.io, "0.0.0")).toBe(1);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).toContain("thread_not_found");
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("fails closed when deleting a locked Thread", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-delete-locked-"));
    const previousState = process.env.NEXORA_STATE_DIR;
    process.env.NEXORA_STATE_DIR = stateRoot;
    try {
      const exec = createIo();
      expect(await runCli(["exec", "--fake", "hello"], exec.io, "0.0.0")).toBe(0);
      const id = (JSON.parse(exec.stdout()) as { threadId: string }).threadId;
      mkdirSync(path.join(stateRoot, "threads", encodeURIComponent(id), ".nexora-lock"), { recursive: true, mode: 0o700 });

      const remove = createIo();
      expect(await runCli(["thread", "delete", id, "--yes"], remove.io, "0.0.0")).toBe(1);
      expect(remove.stdout()).toBe("");
      expect(remove.stderr()).toContain("Thread lock is already held");
    } finally {
      restoreEnv("NEXORA_STATE_DIR", previousState);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("reports thread_not_found when archiving an unknown Thread", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-archive-missing-"));
    try {
      const output = createIo();
      expect(await runCli(["thread", "archive", "thread-does-not-exist", "--state-dir", stateRoot], output.io, "0.0.0")).toBe(1);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).toContain("thread_not_found");
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || !projectionWorkerBuilt)("reports thread_not_found for an unknown Thread", async () => {
    const stateRoot = mkdtempSync(path.join(tmpdir(), "nexora-thread-unknown-"));
    try {
      const output = createIo();
      expect(await runCli(["thread", "show", "thread-does-not-exist", "--state-dir", stateRoot], output.io, "0.0.0")).toBe(1);
      expect(output.stdout()).toBe("");
      expect(output.stderr()).toContain("thread_not_found");
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
}, 30_000);
