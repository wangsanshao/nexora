import { describe, expect, it } from "vitest";

import { InProcessApprovalController } from "../../src/tui/approval-controller.js";
import { approvalResolverInput } from "./approval-fixture.js";

describe("InProcessApprovalController", () => {
  it("exposes a pending request and resolves it when approved", async () => {
    const controller = new InProcessApprovalController();
    const pending = controller.resolver.resolve(approvalResolverInput());

    expect(controller.current()).toMatchObject({
      approvalId: "approval-1",
      toolName: "apply_patch",
      risk: "write",
      purpose: null,
      title: "approval · apply_patch (write)",
      target: "src/a.ts",
      argumentsHash: "sha256:arguments",
    });

    expect(controller.respond("approved")).toBe(true);
    await expect(pending).resolves.toEqual({ status: "approved", reason: null });
    expect(controller.current()).toBeNull();
    expect(controller.respond("approved")).toBe(false);
    controller.close();
  });

  it("reports a user denial", async () => {
    const controller = new InProcessApprovalController();
    const pending = controller.resolver.resolve(approvalResolverInput({ purpose: "metadata-loss" }));

    expect(controller.current()).toMatchObject({
      purpose: "metadata-loss",
      title: "approval · apply_patch (write, metadata-loss)",
    });
    expect(controller.respond("denied")).toBe(true);
    await expect(pending).resolves.toEqual({ status: "denied", reason: "user_denied" });
    controller.close();
  });

  it("queues parallel requests in arrival order", async () => {
    const controller = new InProcessApprovalController();
    const first = controller.resolver.resolve(approvalResolverInput({ approvalId: "approval-1" }));
    const second = controller.resolver.resolve(approvalResolverInput({ approvalId: "approval-2" }));

    expect(controller.current()?.approvalId).toBe("approval-1");
    controller.respond("approved");
    expect(controller.current()?.approvalId).toBe("approval-2");
    controller.respond("denied");

    await expect(first).resolves.toMatchObject({ status: "approved" });
    await expect(second).resolves.toMatchObject({ status: "denied" });
    controller.close();
  });

  it("cancels a pending request when the Turn is aborted", async () => {
    const controller = new InProcessApprovalController();
    const abort = new AbortController();
    const pending = controller.resolver.resolve(approvalResolverInput({ signal: abort.signal }));

    abort.abort();
    await expect(pending).resolves.toEqual({ status: "cancelled", reason: "approval_wait_cancelled" });
    expect(controller.current()).toBeNull();
    expect(controller.respond("approved")).toBe(false);
    controller.close();
  });

  it("rejects requests after close and cancels whatever is pending", async () => {
    const controller = new InProcessApprovalController();
    const pending = controller.resolver.resolve(approvalResolverInput());

    controller.close();
    await expect(pending).resolves.toEqual({ status: "cancelled", reason: "approval_controller_closed" });
    await expect(controller.resolver.resolve(approvalResolverInput({ approvalId: "approval-9" }))).resolves.toEqual({
      status: "cancelled",
      reason: "approval_controller_closed",
    });
  });

  it("notifies observers when a request appears and resolves", async () => {
    const controller = new InProcessApprovalController();
    let notifications = 0;
    const unsubscribe = controller.onChange(() => (notifications += 1));

    const pending = controller.resolver.resolve(approvalResolverInput());
    expect(notifications).toBe(1);
    controller.respond("approved");
    await pending;
    expect(notifications).toBe(2);

    unsubscribe();
    controller.resolver.resolve(approvalResolverInput({ approvalId: "approval-3" }));
    expect(notifications).toBe(2);
    controller.close();
  });

  it("derives the target from the first structured patch change", async () => {
    const controller = new InProcessApprovalController();
    const pending = controller.resolver.resolve(
      approvalResolverInput({ arguments: { changes: [{ relativePath: "src/b.ts", find: "a", replace: "b" }] } }),
    );
    expect(controller.current()?.target).toBe("src/b.ts");
    controller.respond("approved");
    await pending;
    controller.close();
  });

  it("shows only a sanitized target string", async () => {
    const controller = new InProcessApprovalController();
    const withControlChars = controller.resolver.resolve(
      approvalResolverInput({ arguments: { path: "a\u0000b\nc.ts", find: "x" } }),
    );
    expect(controller.current()?.target).toBe("a b c.ts");
    controller.respond("denied");
    await expect(withControlChars).resolves.toMatchObject({ status: "denied" });

    const withoutTarget = controller.resolver.resolve(approvalResolverInput({ arguments: { find: "x" } }));
    expect(controller.current()?.target).toBeNull();
    controller.respond("denied");
    await withoutTarget;
    controller.close();
  });
});
