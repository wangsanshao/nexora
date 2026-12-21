import { describe, expect, it } from "vitest";

import { ApprovalQueue } from "../../../src/application/approval/approval-queue.js";
import { BypassApprovalSwitch } from "../../../src/application/tools/bypass-approval-switch.js";
import { approvalResolverInput } from "../../tui/approval-fixture.js";

describe("BypassApprovalSwitch", () => {
  it("defaults to interactive and queues a request through the wrapped resolver", async () => {
    const approvals = new ApprovalQueue();
    const bypass = new BypassApprovalSwitch(approvals.resolver);

    expect(bypass.bypass).toBe(false);
    const pending = bypass.resolver.resolve(approvalResolverInput());
    expect(approvals.current()).not.toBeNull();
    approvals.respond("approved");
    await expect(pending).resolves.toEqual({ status: "approved", reason: null });
    approvals.close();
  });

  it("auto-approves without queuing once toggled on", async () => {
    const approvals = new ApprovalQueue();
    const bypass = new BypassApprovalSwitch(approvals.resolver);

    expect(bypass.toggle()).toBe(true);
    expect(bypass.bypass).toBe(true);
    await expect(bypass.resolver.resolve(approvalResolverInput())).resolves.toEqual({ status: "approved" });
    // Nothing is queued: the interactive controller never sees the request.
    expect(approvals.current()).toBeNull();
    approvals.close();
  });

  it("toggles back to interactive, still respecting abort in auto-approve mode", async () => {
    const approvals = new ApprovalQueue();
    const bypass = new BypassApprovalSwitch(approvals.resolver, { initial: true });

    expect(bypass.bypass).toBe(true);
    const aborted = new AbortController();
    aborted.abort();
    await expect(bypass.resolver.resolve(approvalResolverInput({ signal: aborted.signal })))
      .resolves.toEqual({ status: "cancelled", reason: "approval_wait_cancelled" });

    expect(bypass.toggle()).toBe(false);
    expect(bypass.bypass).toBe(false);
    const pending = bypass.resolver.resolve(approvalResolverInput());
    expect(approvals.current()).not.toBeNull();
    approvals.respond("denied");
    await expect(pending).resolves.toEqual({ status: "denied", reason: "user_denied" });
    approvals.close();
  });

  it("sets a specific tier instead of toggling, so a picker can select either row", async () => {
    const approvals = new ApprovalQueue();
    const bypass = new BypassApprovalSwitch(approvals.resolver);

    expect(bypass.set(true)).toBe(true);
    expect(bypass.bypass).toBe(true);
    await expect(bypass.resolver.resolve(approvalResolverInput())).resolves.toEqual({ status: "approved" });
    expect(approvals.current()).toBeNull();

    // Setting the same value is idempotent and does not flip back.
    expect(bypass.set(true)).toBe(true);
    expect(bypass.bypass).toBe(true);

    expect(bypass.set(false)).toBe(false);
    expect(bypass.bypass).toBe(false);
    const pending = bypass.resolver.resolve(approvalResolverInput());
    expect(approvals.current()).not.toBeNull();
    approvals.respond("approved");
    await expect(pending).resolves.toEqual({ status: "approved", reason: null });
    approvals.close();
  });
});
