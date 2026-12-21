import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SegmentedThreadJournal } from "../../src/adapters/persistence/segmented-thread-journal.js";
import { ApprovalQueue } from "../../src/application/approval/approval-queue.js";
import { createDefaultConfig, resolveConfig } from "../../src/application/config/resolver.js";
import { threadId } from "../../src/domain/model.js";
import { replayThread } from "../../src/domain/reducer.js";
import { surfaceOptions, type SurfaceCommandArgs } from "../../src/cli/surface.js";
import type { CliIo, CliRunOptions } from "../../src/cli/types.js";
import { testStateDirectoryHooks } from "../adapters/persistence/test-state-directory-hooks.js";
import { runCli } from "../fixtures/isolated-cli.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function tempDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexora-max-sampling-steps-"));
  roots.push(directory);
  return directory;
}

function capture(): { io: CliIo; stdout(): string; stderr(): string } {
  let out = "";
  let err = "";
  return {
    io: { stdout: { write: (text: string) => { out += text; } }, stderr: { write: (text: string) => { err += text; } } },
    stdout: () => out,
    stderr: () => err,
  };
}

function storedState(stateRoot: string) {
  const directories = readdirSync(path.join(stateRoot, "threads"));
  expect(directories).toHaveLength(1);
  const manifest = JSON.parse(readFileSync(path.join(stateRoot, "threads", directories[0]!, "journal.manifest.json"), "utf8")) as { threadId: string };
  return replayThread(SegmentedThreadJournal.readRecords(threadId(manifest.threadId), stateRoot, { stateDirectoryHooks: testStateDirectoryHooks }));
}

describe("maxSamplingSteps wiring", () => {
  it("exec --fake honours -c maxSamplingSteps=1 and fails with max_sampling_steps_exceeded", async () => {
    const output = capture();
    const state = path.join(tempDirectory(), "state");
    const code = await runCli(["exec", "--fake", "--state-dir", state, "-c", "maxSamplingSteps=1", "hi"], output.io, "0.0.0");
    // The fake provider's first response is a tool call, so a limit of one round
    // cannot reach a final answer and the Turn fails instead of completing.
    expect(code).toBe(1);
    expect(output.stdout()).toContain('"status":"failed"');
    const persisted = storedState(state);
    expect(persisted.turns.at(-1)?.terminalFailure?.code).toBe("max_sampling_steps_exceeded");
  });

  it("exec --fake completes under the default limit", async () => {
    const output = capture();
    const state = path.join(tempDirectory(), "state");
    const code = await runCli(["exec", "--fake", "--state-dir", state, "hi"], output.io, "0.0.0");
    expect(code).toBe(0);
    expect(output.stdout()).toContain('"status":"completed"');
  });

  it("surfaceOptions reads maxSamplingSteps from the resolved config", async () => {
    const stateRoot = path.join(tempDirectory(), "state");
    const defaults = createDefaultConfig({ stateDir: stateRoot });
    const resolved = resolveConfig({ defaults, cli: { maxSamplingSteps: 42 } });
    const options: CliRunOptions = { resolvedConfig: resolved };
    const parsed: SurfaceCommandArgs = {
      workspaceRoot: tempDirectory(),
      cwd: ".",
      stateRoot,
      thread: null,
      allowApplyPatch: false,
      allowNodeExec: false,
      imagePaths: [],
    };
    const built = await surfaceOptions(
      parsed,
      new ApprovalQueue(),
      options,
      "test",
      () => undefined,
      new AbortController().signal,
    );
    expect(built.maxSamplingSteps).toBe(42);
  });
});
