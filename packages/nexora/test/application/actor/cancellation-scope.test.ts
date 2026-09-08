import { describe, expect, it } from "vitest";

import { CancellationScope } from "../../../src/application/actor/cancellation-scope.js";

describe("CancellationScope", () => {
  it("propagates parent cancellation to descendants with the same reason", () => {
    const root = new CancellationScope();
    const child = root.child();
    const grandchild = child.child();
    const reason = new Error("shutdown");

    root.abort(reason);

    expect(root.signal.reason).toBe(reason);
    expect(child.signal.reason).toBe(reason);
    expect(grandchild.signal.reason).toBe(reason);
  });

  it("keeps child cancellation isolated from parent and siblings", () => {
    const root = new CancellationScope();
    const first = root.child();
    const second = root.child();

    first.abort(new Error("interrupt"));

    expect(first.signal.aborted).toBe(true);
    expect(root.signal.aborted).toBe(false);
    expect(second.signal.aborted).toBe(false);
  });

  it("creates an already-aborted child from an aborted parent", () => {
    const root = new CancellationScope();
    const reason = new Error("shutdown");
    root.abort(reason);

    const child = root.child();

    expect(child.signal.aborted).toBe(true);
    expect(child.signal.reason).toBe(reason);
  });

  it("keeps the first abort reason and allows listener disposal", () => {
    const parent = new CancellationScope();
    const child = parent.child();
    const first = new Error("first");

    child.abort(first);
    child.abort(new Error("second"));
    child.dispose();
    parent.abort(new Error("parent"));

    expect(child.signal.reason).toBe(first);
  });
});
