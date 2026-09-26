import { describe, expect, it } from "vitest";

import { createFakeEchoTool, createFakeReadFileTool } from "../../../src/application/tools/fake-tools.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";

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

  it("keeps old snapshots immutable after registry refresh", () => {
    const registry = new ToolRegistry();
    registry.register(createFakeEchoTool());
    const oldSnapshot = registry.snapshot();
    registry.register(createFakeReadFileTool({ files: {} }));
    const newSnapshot = registry.snapshot();

    expect(oldSnapshot.entries.map(({ name }) => name)).toEqual(["fake_echo"]);
    expect(newSnapshot.entries.map(({ name }) => name)).toEqual(["fake_echo", "read_file"]);
  });
});
