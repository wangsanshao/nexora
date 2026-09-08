import { describe, expect, it } from "vitest";

import {
  BoundedMailbox,
  MAILBOX_CLOSED,
} from "../../../src/application/actor/bounded-mailbox.js";

describe("BoundedMailbox", () => {
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid capacity %s",
    (capacity) => {
      expect(() => new BoundedMailbox(capacity)).toThrow(
        "mailbox capacity must be a positive safe integer",
      );
    },
  );

  it("delivers accepted values in FIFO order and applies hard backpressure", async () => {
    const mailbox = new BoundedMailbox<string>(2);

    expect(mailbox.offer("first")).toBe("accepted");
    expect(mailbox.offer("second")).toBe("accepted");
    expect(mailbox.offer("full")).toBe("full");
    expect(mailbox.size).toBe(2);

    expect(await mailbox.take()).toBe("first");
    expect(mailbox.offer("third")).toBe("accepted");
    expect(await mailbox.take()).toBe("second");
    expect(await mailbox.take()).toBe("third");
  });

  it("hands a value directly to the single waiting consumer", async () => {
    const mailbox = new BoundedMailbox<string>(1);
    const pending = mailbox.take();

    expect(mailbox.offer("value")).toBe("accepted");
    expect(mailbox.size).toBe(0);
    expect(await pending).toBe("value");
  });

  it("rejects a second concurrent consumer", async () => {
    const mailbox = new BoundedMailbox<string>(1);
    const first = mailbox.take();

    await expect(mailbox.take()).rejects.toThrow("supports only one consumer");
    mailbox.close();
    expect(await first).toBe(MAILBOX_CLOSED);
  });

  it("waits for capacity for an internal put without exceeding hard bounds", async () => {
    const mailbox = new BoundedMailbox<string>(1);
    mailbox.offer("external");
    const internal = mailbox.put("completion");

    expect(mailbox.size).toBe(1);
    expect(mailbox.pendingPutCount).toBe(1);
    expect(await mailbox.take()).toBe("external");
    await expect(internal).resolves.toBe("accepted");
    expect(mailbox.size).toBe(1);
    expect(await mailbox.take()).toBe("completion");
  });

  it("bounds waiting producers and supports cancellation", async () => {
    const mailbox = new BoundedMailbox<string>(1);
    mailbox.offer("buffered");
    const controller = new AbortController();
    const waiting = mailbox.put("waiting", controller.signal);

    await expect(mailbox.put("overflow")).rejects.toThrow("pending producer capacity is full");
    controller.abort(new Error("cancelled"));
    await expect(waiting).rejects.toThrow("cancelled");
    expect(mailbox.pendingPutCount).toBe(0);
  });

  it("closes graceful puts that have not yet been accepted", async () => {
    const mailbox = new BoundedMailbox<string>(1);
    mailbox.offer("buffered");
    const waiting = mailbox.put("waiting");

    mailbox.close();

    await expect(waiting).resolves.toBe("closed");
    expect(await mailbox.take()).toBe("buffered");
    expect(await mailbox.take()).toBe(MAILBOX_CLOSED);
  });

  it("closes gracefully after draining accepted values", async () => {
    const mailbox = new BoundedMailbox<string>(2);
    mailbox.offer("first");
    mailbox.offer("second");

    mailbox.close();

    expect(mailbox.closed).toBe(true);
    expect(mailbox.offer("late")).toBe("closed");
    expect(await mailbox.take()).toBe("first");
    expect(await mailbox.take()).toBe("second");
    expect(await mailbox.take()).toBe(MAILBOX_CLOSED);
    mailbox.close();
  });

  it("aborts a pending consumer and returns buffered values", async () => {
    const waitingMailbox = new BoundedMailbox<string>(1);
    const pending = waitingMailbox.take();
    const reason = new Error("faulted");

    expect(waitingMailbox.abort(reason)).toEqual([]);
    await expect(pending).rejects.toBe(reason);
    expect(waitingMailbox.offer("late")).toBe("closed");

    const bufferedMailbox = new BoundedMailbox<string>(2);
    bufferedMailbox.offer("first");
    bufferedMailbox.offer("second");
    expect(bufferedMailbox.abort(reason)).toEqual(["first", "second"]);
    await expect(bufferedMailbox.take()).rejects.toBe(reason);
    expect(bufferedMailbox.abort(new Error("ignored"))).toEqual([]);
  });
});
