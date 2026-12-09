import { describe, expect, it } from "vitest";

import {
  MAX_DURABLE_RECORD_BYTES,
  RUNTIME_STEP_SNAPSHOT_LIMITS,
} from "../../../src/application/client/step-snapshot-limits.js";
import { cliStepSnapshotLimits } from "../../../src/cli/limits.js";
import { hashCanonicalJson, hashText } from "../../../src/domain/canonical-hash.js";
import type { JsonObject } from "../../../src/domain/json-value.js";
import {
  assertStepSnapshotLimitsFitStorage,
  parseStepSnapshot,
  parseStoredStepSnapshot,
  STORED_STEP_SNAPSHOT_LIMITS,
} from "../../../src/domain/step-snapshot.js";

const limits = RUNTIME_STEP_SNAPSHOT_LIMITS;

interface Shape {
  readonly fragments: number;
  readonly fragmentBytes: number;
  readonly fragmentChar?: string;
  readonly tools: number;
  readonly schemaBytes: number;
  readonly descriptionBytes: number;
  readonly items?: number;
}

function schemaOfAboutBytes(bytes: number): JsonObject {
  const overhead = JSON.stringify({ type: "object", properties: { p: { type: "string", description: "" } } }).length;
  return { type: "object", properties: { p: { type: "string", description: "s".repeat(Math.max(0, bytes - overhead)) } } };
}

function snapshotOf(shape: Shape) {
  const char = shape.fragmentChar ?? "r";
  const visibleSpecs = Array.from({ length: shape.tools }, (_, index) => ({
    name: `tool_${index}`,
    description: "d".repeat(shape.descriptionBytes),
    inputSchema: schemaOfAboutBytes(shape.schemaBytes),
  }));
  const itemIds = Array.from({ length: shape.items ?? 0 }, (_, index) => `model-item-${String(index).padStart(6, "0")}`);
  return {
    id: "step-1",
    capturedAt: "2026-09-01T00:00:05.000Z",
    model: {
      provider: "p", model: "m",
      capabilities: { toolCalls: true, parallelToolCalls: false, reasoningSummaries: false, providerOpaqueState: false, structuredOutput: false },
      opaqueStateCompatibilityKey: null, parameters: {}, outputSchema: null,
    },
    tools: {
      catalogRevision: "catalog-1",
      visibleSpecsHash: hashCanonicalJson(visibleSpecs),
      entries: visibleSpecs.map(({ name }) => ({ name, revision: "r1" })),
      visibleSpecs,
    },
    environment: { cwd: "/w", workspaceRoots: ["/w"], platform: "darwin", shell: "/bin/zsh", gitHead: null },
    context: {
      windowId: "window-step-1",
      itemIds,
      consumedSteerItemIds: itemIds.slice(0, 8),
      fragments: Array.from({ length: shape.fragments }, (_, index) => {
        const content = char.repeat(shape.fragmentBytes);
        return { key: `rule:${String(index).padStart(3, "0")}`, role: "system", priority: index, content, contentHash: hashText(content) };
      }),
      estimatedTokens: 1,
      compactionCheckpointId: null,
    },
    configRevision: "config-1",
    policyRevision: "policy-1",
  };
}

/** The durable record around the snapshot: envelope, ids and the repeated steer ids. */
function recordBytes(snapshot: unknown): number {
  const record = {
    storageSchemaVersion: 1,
    recordId: "record-0000000000",
    recordSequence: 9_999_999,
    threadId: "thread-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    recordedAt: "2026-09-01T00:00:05.000Z",
    causationId: { type: "command", id: "command-0000000000" },
    correlationId: "correlation-0000000000",
    payload: {
      type: "samplingStep.started",
      turnId: "turn-0000000000",
      stepId: "step-1",
      ordinal: 4,
      consumedSteerItemIds: (snapshot as { context: { consumedSteerItemIds: string[] } }).context.consumedSteerItemIds,
      snapshot,
    },
  };
  return Buffer.byteLength(JSON.stringify(record), "utf8");
}

describe("runtime StepSnapshot limits", () => {
  it("is a single frozen source shared by the CLI and fits the storage v1 ceilings", () => {
    expect(cliStepSnapshotLimits).toBe(RUNTIME_STEP_SNAPSHOT_LIMITS);
    expect(Object.isFrozen(limits)).toBe(true);
    expect(Object.isFrozen(limits.jsonValue)).toBe(true);
    expect(() => assertStepSnapshotLimitsFitStorage(limits)).not.toThrow();
    for (const name of ["maxTools", "maxContextFragments", "maxFragmentBytes", "maxTotalFragmentBytes", "maxToolSchemaBytes", "maxTotalToolSchemaBytes"] as const) {
      expect(limits[name]).toBeLessThanOrEqual(STORED_STEP_SNAPSHOT_LIMITS[name]);
    }
  });

  it("raises the capacity that rules, skills and MCP tools need", () => {
    expect(limits.maxContextFragments).toBeGreaterThanOrEqual(32);
    expect(limits.maxTotalFragmentBytes).toBeGreaterThanOrEqual(96 * 1_024);
    expect(limits.maxTools).toBeGreaterThanOrEqual(64);
    expect(limits.maxToolSchemaBytes).toBeGreaterThanOrEqual(16 * 1_024);
  });

  it("keeps the context item cap far above a normal tool loop but below the storage ceiling", () => {
    // Item count is now a compaction trigger, not an early hard cut: the cap must
    // be high enough that normal many-tool turns never reach it, yet it stays a
    // sanity value far below the storage schema v1 ceiling and the JSON array cap.
    expect(limits.maxContextItems).toBeGreaterThanOrEqual(512);
    expect(limits.maxContextItems).toBeLessThan(STORED_STEP_SNAPSHOT_LIMITS.maxContextItems);
    expect(limits.maxContextItems).toBeLessThanOrEqual(limits.jsonValue.maxArrayItems);
  });

  it("keeps the serialized-snapshot cap at most half of the 1 MiB record ceiling", () => {
    expect(limits.jsonValue.maxTotalBytes * 2).toBeLessThanOrEqual(MAX_DURABLE_RECORD_BYTES);
  });

  // Every shape below is adversarial in a different axis. Whichever the parser
  // accepts must serialize into a record with at least 40% headroom; whichever
  // would exceed the budget must be rejected before it can be committed.
  const shapes: readonly (readonly [string, Shape, "accepted" | "rejected"])[] = [
    ["fragments and tools each at their individual caps", {
      fragments: 32, fragmentBytes: 3 * 1_024, tools: 64, schemaBytes: 2_560, descriptionBytes: 1_024, items: 64,
    }, "accepted"],
    ["one maximal fragment", {
      fragments: 1, fragmentBytes: limits.maxFragmentBytes, tools: 4, schemaBytes: 2_048, descriptionBytes: 512, items: 64,
    }, "accepted"],
    ["CJK fragments (3 bytes per character) up to the fragment total", {
      fragments: 3, fragmentBytes: Math.floor(limits.maxFragmentBytes / 3), fragmentChar: "界", tools: 8, schemaBytes: 4_096, descriptionBytes: 1_024, items: 64,
    }, "accepted"],
    ["JSON-escape inflated fragments (6 bytes per control character)", {
      fragments: 3, fragmentBytes: limits.maxFragmentBytes, fragmentChar: "\u0001", tools: 64, schemaBytes: 2_560, descriptionBytes: 1_024, items: 64,
    }, "rejected"],
    ["maximal tool schemas and descriptions", {
      fragments: 32, fragmentBytes: 3 * 1_024, tools: 64, schemaBytes: 10 * 1_024, descriptionBytes: 4 * 1_024, items: 64,
    }, "rejected"],
  ];

  it.each(shapes)("worst case: %s", (_name, shape, expected) => {
    const input = snapshotOf(shape);
    if (expected === "rejected") {
      expect(() => parseStepSnapshot(input, limits)).toThrow(/JSON total byte limit/);
      return;
    }
    const parsed = parseStepSnapshot(input, limits);
    const bytes = recordBytes(parsed);
    expect(bytes).toBeLessThan(MAX_DURABLE_RECORD_BYTES * 0.6);
    // The stored-record parser (replay) accepts everything the runtime accepts.
    expect(() => parseStoredStepSnapshot(parsed)).not.toThrow();
  });

  it("bounds the serialized snapshot at the cap, so no accepted snapshot can approach 1 MiB", () => {
    // Grow descriptions until the parser refuses; the largest accepted record must still fit.
    let largest = 0;
    for (const descriptionBytes of [1_024, 4_096, 8_192, 16_384, 24_000, 32_000]) {
      const input = snapshotOf({ fragments: 32, fragmentBytes: 3 * 1_024, tools: 64, schemaBytes: 2_560, descriptionBytes, items: 64 });
      try {
        largest = Math.max(largest, recordBytes(parseStepSnapshot(input, limits)));
      } catch (error) {
        expect(error).toBeInstanceOf(RangeError);
      }
    }
    expect(largest).toBeGreaterThan(limits.jsonValue.maxTotalBytes * 0.5);
    expect(largest).toBeLessThan(MAX_DURABLE_RECORD_BYTES * 0.6);
  });

  it("accepts a nested MCP-style input schema within the depth limit", () => {
    let schema: JsonObject = { type: "string" };
    for (let depth = 0; depth < 12; depth += 1) schema = { type: "object", properties: { child: schema } };
    const input = snapshotOf({ fragments: 1, fragmentBytes: 16, tools: 1, schemaBytes: 64, descriptionBytes: 8 });
    const spec = { name: "tool_0", description: "d", inputSchema: schema };
    const tools = { ...input.tools, visibleSpecs: [spec], visibleSpecsHash: hashCanonicalJson([spec]) };
    expect(() => parseStepSnapshot({ ...input, tools }, limits)).not.toThrow();
  });
});
