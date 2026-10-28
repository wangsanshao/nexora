import { describe, expect, it } from "vitest";

import {
  createToolCallIntentV1,
  createToolCallIntentV2,
  hashCanonicalIntent,
  canonicalIntentBytes,
  type CanonicalIntentV1,
} from "../../src/domain/canonical-intent.js";
import { samplingStepId, threadId, toolCallId, turnId } from "../../src/domain/model.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CALL_ID = toolCallId("call-1");

function intent(overrides: Partial<CanonicalIntentV1> = {}): CanonicalIntentV1 {
  const base = createToolCallIntentV1({
    call: {
      threadId: THREAD_ID,
      turnId: TURN_ID,
      stepId: STEP_ID,
      callId: CALL_ID,
      callIndex: 0,
    },
    tool: { name: "read_file", revision: "tool:v1" },
    argumentsHash: "sha256:args",
    arguments: { path: "a.txt", options: { encoding: "utf8", flags: ["x", "y"] } },
    snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:tools" },
    environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
    policyRevision: "policy-1",
  });
  return { ...base, ...overrides } as CanonicalIntentV1;
}

describe("canonical intent v2", () => {
  it("preserves Unicode spelling, environment case, path separators and signed zero", () => {
    const make = (argumentsValue: CanonicalIntentV1["arguments"]) => createToolCallIntentV2({ ...intent(), arguments: argumentsValue });
    expect(hashCanonicalIntent(make({ text: "e\u0301" }))).not.toBe(hashCanonicalIntent(make({ text: "é" })));
    expect(hashCanonicalIntent(make({ "e\u0301": 1, "é": 2 }))).not.toBe(hashCanonicalIntent(make({ "é": 2 })));
    expect(hashCanonicalIntent(make({ number: -0 }))).not.toBe(hashCanonicalIntent(make({ number: 0 })));
    const windows = createToolCallIntentV2({ ...intent(), environment: { cwd: "C:\\Workspace", workspaceRoots: ["C:\\Workspace"], platform: "win32" } });
    expect(hashCanonicalIntent(windows)).not.toBe(hashCanonicalIntent(createToolCallIntentV2({ ...windows, environment: { ...windows.environment, cwd: "c:/workspace" } })));
    expect(hashCanonicalIntent(make({ env: { Path: "a", PATH: "b" } }))).not.toBe(hashCanonicalIntent(make({ env: { PATH: "b" } })));
  });

  it("orders object keys by UTF-8 bytes, not locale, and retains v1 separately", () => {
    const left = createToolCallIntentV2({ ...intent(), arguments: { z: 1, ä: 2, a: 3 } });
    const right = createToolCallIntentV2({ ...intent(), arguments: { ä: 2, a: 3, z: 1 } });
    expect(hashCanonicalIntent(left)).toBe(hashCanonicalIntent(right));
    expect(Buffer.from(canonicalIntentBytes(left)).toString("utf8")).toContain('"arguments":{"a":3,"z":1,"ä":2}');
    expect(hashCanonicalIntent(left)).not.toBe(hashCanonicalIntent(intent()));
    expect(hashCanonicalIntent(intent({ arguments: { text: "e\u0301" } }))).toBe(hashCanonicalIntent(intent({ arguments: { text: "é" } })));
  });

  it("rejects malformed Unicode and oversized or non-finite values", () => {
    expect(() => createToolCallIntentV2({ ...intent(), arguments: { text: "\ud800" } })).toThrow("surrogate");
    expect(() => createToolCallIntentV2({ ...intent(), arguments: { number: Infinity } })).toThrow("finite");
    expect(() => createToolCallIntentV2({ ...intent(), arguments: { text: "a".repeat(128 * 1024 + 1) } })).toThrow("byte limit");
  });
});

describe("canonical intent", () => {
  it("hashes identical intents stably", () => {
    expect(hashCanonicalIntent(intent())).toBe(hashCanonicalIntent(intent()));
    expect(Buffer.from(canonicalIntentBytes(intent())).toString("utf8")).toContain('"intentSchemaVersion":1');
  });

  it("is independent of object key insertion order but sensitive to array order", () => {
    const left = intent({ arguments: { a: 1, b: 2 } });
    const right = intent({ arguments: { b: 2, a: 1 } });
    expect(hashCanonicalIntent(left)).toBe(hashCanonicalIntent(right));

    expect(hashCanonicalIntent(intent({ arguments: ["a", "b"] }))).not.toBe(
      hashCanonicalIntent(intent({ arguments: ["b", "a"] })),
    );
  });

  it("normalizes unicode strings to NFC", () => {
    expect(hashCanonicalIntent(intent({ arguments: { text: "e\u0301" } }))).toBe(
      hashCanonicalIntent(intent({ arguments: { text: "é" } })),
    );
  });

  it("changes hash when version, tool, arguments, environment, policy, or backend changes", () => {
    const baseHash = hashCanonicalIntent(intent());
    expect(hashCanonicalIntent({ ...intent(), intentSchemaVersion: 2 as never })).not.toBe(baseHash);
    expect(hashCanonicalIntent(intent({ tool: { name: "read_file", revision: "tool:v2" } }))).not.toBe(baseHash);
    expect(hashCanonicalIntent(intent({ arguments: { path: "b.txt" } }))).not.toBe(baseHash);
    expect(hashCanonicalIntent(intent({ environment: { cwd: "/other", workspaceRoots: ["/workspace"], platform: "darwin" } }))).not.toBe(baseHash);
    expect(hashCanonicalIntent(intent({ environment: { cwd: "/workspace", workspaceRoots: ["/workspace", "/other"], platform: "darwin" } }))).not.toBe(baseHash);
    expect(hashCanonicalIntent(intent({ policyRevision: "policy-2" }))).not.toBe(baseHash);
    expect(hashCanonicalIntent(intent({ backend: { kind: "file", revision: "backend-1" } }))).not.toBe(baseHash);
    expect(hashCanonicalIntent(intent({ preconditions: { realPath: "/workspace/a.txt", sizeBytes: 1 } }))).not.toBe(baseHash);
  });

  it("defaults preconditions to null and canonicalizes them", () => {
    expect(intent().preconditions).toBeNull();
    expect(hashCanonicalIntent(intent({ preconditions: { b: 2, a: "e\u0301" } }))).toBe(
      hashCanonicalIntent(intent({ preconditions: { a: "é", b: 2 } })),
    );
  });

  it("rejects invalid preconditions", () => {
    expect(() => createToolCallIntentV1({
      call: { threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId: CALL_ID, callIndex: 0 },
      tool: { name: "read_file", revision: "tool:v1" },
      argumentsHash: "sha256:args",
      arguments: {},
      preconditions: { value: Number.NaN } as never,
      snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:tools" },
      environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
      policyRevision: "policy-1",
    })).toThrow("non-finite");
  });

  it("rejects invalid values", () => {
    expect(() => hashCanonicalIntent(intent({ arguments: { value: Number.NaN } as never }))).toThrow("non-finite");
    expect(() => hashCanonicalIntent(intent({ arguments: { value: Infinity } as never }))).toThrow("non-finite");
    expect(() => createToolCallIntentV1({
      call: { threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId: CALL_ID, callIndex: 0 },
      tool: { name: "read_file", revision: "tool:v1" },
      argumentsHash: "sha256:args",
      arguments: {},
      snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:tools" },
      environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
      policyRevision: "policy-1",
      backend: { kind: "", revision: "backend:v1" },
    })).toThrow("backend.kind");
    expect(() => createToolCallIntentV1({
      call: { threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId: CALL_ID, callIndex: 0 },
      tool: { name: "read_file", revision: "tool:v1" },
      argumentsHash: "sha256:args",
      arguments: {},
      snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:tools" },
      environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
      policyRevision: "policy-1",
      backend: { kind: "file", revision: "" },
    })).toThrow("backend.revision");
    expect(() => createToolCallIntentV1({
      call: { threadId: THREAD_ID, turnId: TURN_ID, stepId: STEP_ID, callId: CALL_ID, callIndex: -1 },
      tool: { name: "read_file", revision: "tool:v1" },
      argumentsHash: "sha256:args",
      arguments: {},
      snapshot: { toolCatalogRevision: "catalog-1", visibleSpecsHash: "sha256:tools" },
      environment: { cwd: "/workspace", workspaceRoots: ["/workspace"], platform: "darwin" },
      policyRevision: "policy-1",
    })).toThrow("call.callIndex");
  });
});
