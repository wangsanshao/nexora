import { describe, expect, it } from "vitest";

import {
  createToolCallIntentV1,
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
