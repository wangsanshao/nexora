import { describe, expect, it } from "vitest";

import { redactLogRecord, scrubString } from "../../../src/adapters/logging/redaction.js";
import { defaultLogBounds, type LogRecord } from "../../../src/domain/log-record.js";

function record(fields: Readonly<Record<string, unknown>>, bindings: Readonly<Record<string, unknown>> = {}, error?: unknown): LogRecord {
  return { time: new Date(0).toISOString(), level: "info", event: "test.event", bindings, fields, error };
}

describe("log redaction", () => {
  it("drops conversation and file content by key, at any depth", () => {
    const { record: redacted, dropped } = redactLogRecord(record({
      provider: "openai",
      prompt: "summarize the secret plan",
      nested: { text: "file body", output: "tool output", patch: "diff --git", keep: 3 },
    }));

    expect(redacted).toMatchObject({ event: "test.event", level: "info", provider: "openai", nested: { keep: 3 } });
    expect(JSON.stringify(redacted)).not.toContain("secret plan");
    expect(JSON.stringify(redacted)).not.toContain("file body");
    expect(JSON.stringify(redacted)).not.toContain("diff --git");
    expect(dropped).toBe(4);
  });

  it("drops credential-shaped keys and scrubs credential shapes in values", () => {
    const { record: redacted } = redactLogRecord(record({
      authorization: "Bearer abcdefghijklmnop",
      apiKey: "sk-abcdefghijklmnopqrstuvwx",
      OPENAI_API_KEY: "sk-abcdefghijklmnopqrstuvwx",
      detail: "header Bearer abcdefghijklmnop and sk-abcdefghijklmnopqrstuvwx",
      pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
      image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAE=",
    }));

    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("abcdefghijklmnop");
    expect(serialized).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(serialized).not.toContain("MIIE");
    expect(serialized).not.toContain("iVBORw0KGgo");
    expect(redacted["detail"]).toBe("header [redacted] and [redacted]");
    expect(scrubString("ok")).toBe("ok");
  });

  it("keeps error names and codes but never the message", () => {
    const error = Object.assign(new Error("prompt was: top secret"), { code: "model_http" });
    const { record: redacted } = redactLogRecord(record({}, {}, error));

    expect(redacted["error"]).toEqual({ name: "Error", code: "model_http" });
    expect(JSON.stringify(redacted)).not.toContain("top secret");
  });

  it("bounds strings, depth, arrays, entries and the whole record", () => {
    const deep = { a: { b: { c: { d: { e: 1 } } } } };
    const longText = "x".repeat(defaultLogBounds.maxStringBytes + 10);
    const many = Array.from({ length: 30 }, (_, index) => index);
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`k${index}`, index]));

    const { record: redacted, truncated } = redactLogRecord(record({ deep, longText, many, wide }));

    expect(String(redacted["longText"]).endsWith("…")).toBe(true);
    expect(Buffer.byteLength(String(redacted["longText"]), "utf8")).toBeLessThanOrEqual(defaultLogBounds.maxStringBytes + 4);
    expect(redacted["deep"]).toEqual({ a: { b: { c: "[depth]" } } });
    expect((redacted["many"] as unknown[]).length).toBe(defaultLogBounds.maxArrayItems + 1);
    expect(Object.keys(redacted["wide"] as object).length).toBe(defaultLogBounds.maxEntries);
    expect(truncated).toBe(true);
  });

  it("survives cycles, throwing getters, binary values and odd primitives", () => {
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic["self"] = cyclic;
    const hostile = Object.defineProperty({ ok: 1 }, "bad", {
      enumerable: true,
      get() { throw new Error("getter exploded"); },
    });
    const { record: redacted } = redactLogRecord(record({
      cyclic,
      hostile,
      bytes: new Uint8Array(3),
      big: 10n,
      notFinite: Number.POSITIVE_INFINITY,
      missing: undefined,
      fn: () => undefined,
    }));

    const serialized = JSON.stringify(redacted);
    expect(serialized).toContain("\"[circular]\"");
    expect(serialized).not.toContain("getter exploded");
    expect(redacted["bytes"]).toEqual({ bytes: 3 });
    expect(redacted["big"]).toBe("10n");
    expect(redacted["notFinite"]).toBe("[number:Infinity]");
    expect(redacted["missing"]).toBeUndefined();
    expect(redacted["fn"]).toBe("[unsupported]");
  });

  it("does not let caller fields overwrite identifiers or the envelope", () => {
    const { record: redacted } = redactLogRecord(record(
      { threadId: "thread-forged", event: "forged.event", level: "error", code: "kept" },
      { threadId: "thread-real", turnId: "turn-real" },
    ));

    expect(redacted).toMatchObject({ event: "test.event", level: "info", threadId: "thread-real", turnId: "turn-real", code: "kept" });
  });

  it("shrinks a record that is still too large after field-level bounds", () => {
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`field${index}`, "y".repeat(500)]));
    const { record: redacted, truncated } = redactLogRecord(record(wide));

    expect(truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(redacted), "utf8")).toBeLessThanOrEqual(defaultLogBounds.maxRecordBytes + 64);
  });
});
