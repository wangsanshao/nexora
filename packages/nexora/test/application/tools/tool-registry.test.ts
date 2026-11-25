import { describe, expect, it } from "vitest";

import { createFakeEchoTool, createFakeReadFileTool } from "../../../src/application/tools/fake-tools.js";
import { ObjectStringFieldContract, ToolRegistry, type ToolDefinition } from "../../../src/application/tools/tool-registry.js";

function metadataTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition<{ readonly path: string }> {
  return {
    name: "metadata_tool",
    description: "Metadata fixture",
    revision: "metadata:v1",
    input: new ObjectStringFieldContract(["path"]),
    concurrency: "parallel-safe",
    sideEffect: "none",
    async execute() {
      return { ok: true };
    },
    ...overrides,
  } as ToolDefinition<{ readonly path: string }>;
}

describe("ToolRegistry", () => {
  it("produces stable sorted snapshots independent of registration order", () => {
    const first = new ToolRegistry();
    first.register(createFakeReadFileTool({ files: { "a.txt": "hello" } }));
    first.register(createFakeEchoTool());

    const second = new ToolRegistry();
    second.register(createFakeEchoTool());
    second.register(createFakeReadFileTool({ files: { "a.txt": "hello" } }));

    expect(first.snapshot().entries).toEqual(second.snapshot().entries);
    expect(first.snapshot().visibleSpecs).toEqual(second.snapshot().visibleSpecs);
    expect(first.snapshot().visibleSpecsHash).toBe(second.snapshot().visibleSpecsHash);
    expect(first.snapshot().catalogRevision).toBe(second.snapshot().catalogRevision);
  });

  it("freezes visible specs and keeps handlers behind resolve", async () => {
    const registry = new ToolRegistry();
    registry.register(createFakeReadFileTool({ files: { "a.txt": "hello" } }));
    const snapshot = registry.snapshot();

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.visibleSpecs)).toBe(true);
    expect(JSON.stringify(snapshot.visibleSpecs)).not.toContain("execute");
    await expect(snapshot.resolve("read_file")?.execute({ path: "a.txt" }, { signal: new AbortController().signal })).resolves.toEqual({
      content: "hello",
    });
  });

  it("keeps intent binding behind resolve and out of visible specs", async () => {
    const registry = new ToolRegistry();
    registry.register(metadataTool({
      prepareIntentBinding(input) {
        const parsed = input as { readonly path: string };
        return {
          preconditions: { path: parsed.path },
          revalidate() {},
        };
      },
    }));
    const snapshot = registry.snapshot();

    expect(JSON.stringify(snapshot.visibleSpecs)).not.toContain("prepareIntentBinding");
    await expect(Promise.resolve(snapshot.resolve("metadata_tool")?.prepareIntentBinding?.({ path: "a.txt" }, { signal: new AbortController().signal }))).resolves.toMatchObject({
      preconditions: { path: "a.txt" },
    });
  });

  it("normalizes and validates runtime metadata without exposing it to visible specs", () => {
    const registry = new ToolRegistry();
    for (const sideEffect of ["none", "read", "write", "process", "network"] as const) {
      registry.register(metadataTool({ name: `tool_${sideEffect}`, sideEffect }));
    }
    registry.register(metadataTool({
      name: "with_runtime",
      backend: { kind: "file", revision: "backend:v1" },
      outputLimits: {
        maxDepth: 4,
        maxArrayItems: 8,
        maxObjectEntries: 8,
        maxStringBytes: 1024,
        maxNodes: 64,
        maxTotalBytes: 4096,
      },
      timeoutMs: 1000,
    }));

    const snapshot = registry.snapshot();
    expect(snapshot.resolve("tool_none")?.backend).toEqual({ kind: "none", revision: "none" });
    expect(snapshot.resolve("with_runtime")).toMatchObject({
      backend: { kind: "file", revision: "backend:v1" },
      timeoutMs: 1000,
      outputLimits: { maxDepth: 4 },
    });
    expect(JSON.stringify(snapshot.visibleSpecs)).not.toContain("backend");
    expect(JSON.stringify(snapshot.visibleSpecs)).not.toContain("timeoutMs");
    expect(JSON.stringify(snapshot.visibleSpecs)).not.toContain("outputLimits");
    expect(Object.isFrozen(snapshot.resolve("with_runtime")?.backend)).toBe(true);
  });

  it("rejects invalid runtime metadata", () => {
    expect(() => new ToolRegistry().register(metadataTool({ backend: { kind: "", revision: "backend:v1" } }))).toThrow("backend kind");
    expect(() => new ToolRegistry().register(metadataTool({ backend: { kind: "file", revision: "" } }))).toThrow("backend revision");
    expect(() => new ToolRegistry().register(metadataTool({ timeoutMs: 0 }))).toThrow("timeoutMs");
    expect(() => new ToolRegistry().register(metadataTool({ timeoutMs: Number.MAX_SAFE_INTEGER + 1 }))).toThrow("timeoutMs");
    expect(() => new ToolRegistry().register(metadataTool({ outputLimits: {
      maxDepth: 0,
      maxArrayItems: 1,
      maxObjectEntries: 1,
      maxStringBytes: 1,
      maxNodes: 1,
      maxTotalBytes: 1,
    } }))).toThrow("outputLimits.maxDepth");
  });

  it("keeps old snapshots immutable after registry refresh", () => {
    const registry = new ToolRegistry();
    registry.register(createFakeEchoTool());
    const oldSnapshot = registry.snapshot();
    registry.register(createFakeReadFileTool({ files: {} }));
    const newSnapshot = registry.snapshot();

    expect(oldSnapshot.entries.map(({ name }) => name)).toEqual(["fake_echo"]);
    expect(newSnapshot.entries.map(({ name }) => name)).toEqual(["fake_echo", "read_file"]);
  });

  it("caps the snapshot and reports skipped tools in registration order", () => {
    const registry = new ToolRegistry();
    registry.register(metadataTool({ name: "builtin_first" }));
    registry.register(metadataTool({ name: "builtin_second" }));
    registry.register(metadataTool({ name: "mcp_late" }));

    const snapshot = registry.snapshot(2);
    expect(snapshot.entries.map(({ name }) => name)).toEqual(["builtin_first", "builtin_second"]);
    expect(snapshot.skipped).toEqual(["mcp_late"]);
    expect(snapshot.resolve("mcp_late")).toBeNull();
    expect(snapshot.resolve("builtin_first")).not.toBeNull();
  });

  it("reports nothing skipped when the catalog fits the cap", () => {
    const registry = new ToolRegistry();
    registry.register(metadataTool({ name: "a" }));
    registry.register(metadataTool({ name: "b" }));

    const snapshot = registry.snapshot(8);
    expect(snapshot.skipped).toEqual([]);
    expect(snapshot.entries.map(({ name }) => name)).toEqual(["a", "b"]);
  });
});
