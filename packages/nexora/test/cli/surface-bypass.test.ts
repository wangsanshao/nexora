import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ApprovalQueue } from "../../src/application/approval/approval-queue.js";
import { createDefaultConfig, resolveConfig } from "../../src/application/config/resolver.js";
import { surfaceOptions } from "../../src/cli/surface.js";
import type { SurfaceCommandArgs } from "../../src/cli/surface.js";
import type { CliRunOptions } from "../../src/cli/types.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function surface(bypass: boolean) {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-surface-bypass-"));
  roots.push(root);
  const homeDirectory = path.join(root, "home");
  const workspaceRoot = path.join(root, "workspace");
  mkdirSync(workspaceRoot, { mode: 0o700 });
  const resolvedConfig = resolveConfig({ defaults: createDefaultConfig({ stateDir: path.join(root, "state"), modelName: "scripted-chat" }) });
  const approvals = new ApprovalQueue();
  const parsed: SurfaceCommandArgs = {
    workspaceRoot,
    cwd: ".",
    stateRoot: path.join(root, "state"),
    thread: null,
    allowApplyPatch: false,
    allowNodeExec: false,
    imagePaths: [],
  };
  const options: CliRunOptions = {
    resolvedConfig,
    configuration: { homeDirectory },
    dangerouslyBypassApprovals: bypass,
  };
  const result = await surfaceOptions(parsed, approvals, options, "cli-test", () => undefined, new AbortController().signal, []);
  return { result, approvals };
}

describe("surface --dangerously-bypass-approvals wiring", () => {
  it("replaces the approval queue with an auto-approve resolver that never queues a request", async () => {
    const { result, approvals } = await surface(true);
    expect(result.approvalResolver).not.toBe(approvals.resolver);
    await expect(result.approvalResolver.resolve({ signal: new AbortController().signal } as never))
      .resolves.toEqual({ status: "approved" });
    // Nothing is queued: the TUI/app-server surfaces would show no modal.
    expect(approvals.current()).toBeNull();
  });

  it("keeps the interactive queue resolver without the flag", async () => {
    const { result, approvals } = await surface(false);
    expect(result.approvalResolver).toBe(approvals.resolver);
  });
});
