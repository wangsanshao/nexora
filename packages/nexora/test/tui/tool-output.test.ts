import { describe, expect, it } from "vitest";

import { previewToolOutput } from "../../src/tui/tool-output.js";

describe("previewToolOutput", () => {
  it("takes strings directly and splits them into lines", () => {
    expect(previewToolOutput("hello\nworld", "read_file", false)).toEqual(["hello", "world"]);
  });

  it("flattens MCP content blocks to text and placeholders", () => {
    const output = {
      content: [
        { type: "text", text: "first" },
        { type: "image", mimeType: "image/png", bytes: 12 },
        { type: "audio", mimeType: "audio/wav", bytes: 8 },
      ],
    };
    expect(previewToolOutput(output, "mcp__server__tool", false)).toEqual([
      "first",
      "Returned image",
      "<audio content>",
    ]);
  });

  it("summarises a non-media MCP block as bounded JSON", () => {
    expect(previewToolOutput({ content: [{ type: "resource", uri: "file:///tmp/a.txt" }] }, "mcp__server__tool", false))
      .toEqual(['{"type":"resource","uri":"file:///tmp/a.txt"}']);
  });

  it("renders an image or audio block placeholder", () => {
    expect(previewToolOutput({ content: [{ type: "image" }] }, "mcp__server__tool", false)).toEqual(["Returned image"]);
    expect(previewToolOutput({ content: [{ type: "audio" }] }, "mcp__server__tool", false)).toEqual(["<audio content>"]);
  });

  it("uses a string content field directly, e.g. read_file output", () => {
    expect(previewToolOutput({ content: "hello\nworld", path: "a.txt" }, "read_file", false)).toEqual([
      "hello",
      "world",
    ]);
  });

  it("summarises other objects, arrays and primitives as bounded JSON", () => {
    expect(previewToolOutput({ error: { code: "not_found" } }, "read_file", false))
      .toEqual(['{"error":{"code":"not_found"}}']);
    expect(previewToolOutput([1, 2, 3], "list_files", false)).toEqual(["[1,2,3]"]);
    expect(previewToolOutput(42, "tool", false)).toEqual(["42"]);
    expect(previewToolOutput(true, "tool", false)).toEqual(["true"]);
    expect(previewToolOutput(null, "tool", false)).toEqual(["null"]);
  });

  it("keeps every output line instead of clipping to a preview budget", () => {
    const six = "a\nb\nc\nd\ne\nf";
    expect(previewToolOutput(six, "read_file", false)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(previewToolOutput(six, "node_exec", true)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(previewToolOutput(six, "apply_patch", false)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("preserves a single long line in full without clipping at 16 KiB", () => {
    const longLine = "x".repeat(20_000);
    const lines = previewToolOutput(longLine, "read_file", false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(longLine);
    expect(lines[0]).not.toContain("…");
  });

  it("returns no lines for an empty or unparsable output", () => {
    expect(previewToolOutput("", "read_file", false)).toEqual([]);
  });
});
