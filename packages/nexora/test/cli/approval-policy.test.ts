import { describe, expect, it } from "vitest";

import { createCliApprovalResolver } from "../../src/cli/approval-policy.js";
import { approvalId } from "../../src/domain/model.js";

const signal = () => new AbortController().signal;

function resolve(options: { allowApplyPatch?: boolean; allowNodeExec?: boolean; allowMetadataLoss?: boolean }, input: {
  name: string;
  risk: "none" | "read" | "write" | "network" | "dangerous-host-access";
  backend?: { kind: string; revision: string };
  purpose?: "execution" | "metadata-loss";
  aborted?: boolean;
}) {
  const resolver = createCliApprovalResolver({
    allowApplyPatch: options.allowApplyPatch === true,
    ...(options.allowNodeExec === undefined ? {} : { allowNodeExec: options.allowNodeExec }),
    ...(options.allowMetadataLoss === undefined ? {} : { allowMetadataLoss: options.allowMetadataLoss }),
  });
  const controller = new AbortController();
  if (input.aborted === true) controller.abort();
  return resolver.resolve({
    approvalId: approvalId("approval-fixture"),
    intent: {
      tool: { name: input.name, revision: "rev" },
      backend: input.backend ?? { kind: "none", revision: "none" },
    } as never,
    decision: { risk: input.risk } as never,
    signal: input.aborted === true ? controller.signal : signal(),
    purpose: input.purpose ?? "execution",
  });
}

describe("CLI approval policy", () => {
  it("approves built-in and MCP read tools", async () => {
    await expect(resolve({}, { name: "read_file", risk: "read" })).resolves.toEqual({ status: "approved" });
    await expect(resolve({}, { name: "mcp__fake__echo", risk: "read", backend: { kind: "mcp", revision: "mcp-fake-v1" } }))
      .resolves.toEqual({ status: "approved" });
  });

  it("denies reads that are neither built in nor MCP-backed", async () => {
    await expect(resolve({}, { name: "web_search", risk: "read" })).resolves.toEqual({ status: "denied", reason: "cli_exec_denied" });
    // A tool that merely looks like an MCP name does not inherit the approval.
    await expect(resolve({}, { name: "mcp__fake__echo", risk: "read", backend: { kind: "none", revision: "none" } }))
      .resolves.toEqual({ status: "denied", reason: "cli_exec_denied" });
  });

  it("denies everything riskier than read, including approved MCP servers", async () => {
    for (const risk of ["write", "network", "dangerous-host-access"] as const) {
      await expect(resolve({ allowApplyPatch: true }, {
        name: "mcp__fake__count",
        risk,
        backend: { kind: "mcp", revision: "mcp-fake-v1" },
      })).resolves.toEqual({ status: "denied", reason: "cli_exec_denied" });
    }
  });

  it("approves apply_patch only with the flag and the exact file backend", async () => {
    const backend = { kind: "file", revision: "node-file-patch:v2" };
    await expect(resolve({ allowApplyPatch: true }, { name: "apply_patch", risk: "write", backend })).resolves.toEqual({ status: "approved" });
    await expect(resolve({}, { name: "apply_patch", risk: "write", backend })).resolves.toEqual({ status: "denied", reason: "cli_exec_denied" });
    await expect(resolve({ allowApplyPatch: true }, { name: "apply_patch", risk: "write", backend: { kind: "file", revision: "other" } }))
      .resolves.toEqual({ status: "denied", reason: "cli_exec_denied" });
  });

  it("approves node_exec only with the flag and the exact execa process backend", async () => {
    const backend = { kind: "process", revision: "execa:v3" };
    await expect(resolve({ allowNodeExec: true }, { name: "node_exec", risk: "dangerous-host-access", backend })).resolves.toEqual({ status: "approved" });
    await expect(resolve({}, { name: "node_exec", risk: "dangerous-host-access", backend })).resolves.toEqual({ status: "denied", reason: "cli_exec_denied" });
    await expect(resolve({ allowNodeExec: true }, { name: "node_exec", risk: "dangerous-host-access", backend: { kind: "process", revision: "other" } }))
      .resolves.toEqual({ status: "denied", reason: "cli_exec_denied" });
    // A write-tier backend must not satisfy the process approval, and vice versa.
    await expect(resolve({ allowApplyPatch: true }, { name: "node_exec", risk: "dangerous-host-access", backend: { kind: "file", revision: "node-file-patch:v2" } }))
      .resolves.toEqual({ status: "denied", reason: "cli_exec_denied" });
  });

  it("keeps metadata loss behind its own acknowledgement", async () => {
    await expect(resolve({ allowMetadataLoss: false }, { name: "read_file", risk: "read", purpose: "metadata-loss" }))
      .resolves.toEqual({ status: "denied", reason: "cli_metadata_loss_denied" });
    await expect(resolve({ allowMetadataLoss: true }, { name: "read_file", risk: "read", purpose: "metadata-loss" }))
      .resolves.toEqual({ status: "approved" });
  });

  it("reports cancellation instead of approving", async () => {
    await expect(resolve({}, { name: "read_file", risk: "read", aborted: true }))
      .resolves.toEqual({ status: "cancelled", reason: "approval_wait_cancelled" });
  });
});
