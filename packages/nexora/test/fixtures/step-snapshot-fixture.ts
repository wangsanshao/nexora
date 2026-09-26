import { hashCanonicalJson, hashText } from "../../src/domain/canonical-hash.js";
import type { JsonObject } from "../../src/domain/json-value.js";
import type { IsoTimestamp, ModelItemId, SamplingStepId } from "../../src/domain/model.js";
import { samplingStepId } from "../../src/domain/model.js";
import {
  parseStepSnapshot,
  type StepSnapshot,
  type StepSnapshotLimits,
  type ValidatedStepSnapshot,
} from "../../src/domain/step-snapshot.js";
import type { StepSnapshotMaterial } from "../../src/application/actor/step-snapshot-capture.js";

export const TEST_STEP_SNAPSHOT_LIMITS: StepSnapshotLimits = {
  maxTools: 4,
  maxContextItems: 8,
  maxContextFragments: 4,
  maxFragmentBytes: 128,
  maxTotalFragmentBytes: 256,
  maxParametersBytes: 256,
  maxToolSchemaBytes: 256,
  maxTotalToolSchemaBytes: 512,
  maxEstimatedTokens: 1_000,
  jsonValue: {
    maxDepth: 12,
    maxArrayItems: 16,
    maxObjectEntries: 32,
    maxStringBytes: 256,
    maxNodes: 256,
    maxTotalBytes: 4_096,
  },
};

export interface StepSnapshotFixtureOptions {
  readonly stepId?: SamplingStepId;
  readonly capturedAt?: IsoTimestamp;
  readonly itemIds?: readonly ModelItemId[];
  readonly consumedSteerItemIds?: readonly ModelItemId[];
  readonly configRevision?: string;
  readonly policyRevision?: string;
  readonly visibleSpecsHash?: string;
  readonly toolInputSchema?: JsonObject;
  readonly cwd?: string;
  readonly fragmentContent?: string;
  readonly fragmentContentHash?: string;
  readonly parameters?: JsonObject;
}

export function createStepSnapshotInput(options: StepSnapshotFixtureOptions = {}): StepSnapshot {
  const material = createCaptureMaterial(options);
  return {
    id: options.stepId ?? samplingStepId("step-1"),
    capturedAt: options.capturedAt ?? "2026-09-01T00:00:05.000Z",
    model: material.model,
    tools: material.tools,
    environment: material.environment,
    context: {
      windowId: material.context.windowId,
      itemIds: [...material.context.itemIds],
      consumedSteerItemIds: [...(options.consumedSteerItemIds ?? [])],
      fragments: material.context.fragments,
      estimatedTokens: material.context.estimatedTokens,
      compactionCheckpointId: material.context.compactionCheckpointId,
    },
    configRevision: options.configRevision ?? "config-1",
    policyRevision: material.policyRevision,
  };
}

export function createValidatedStepSnapshot(
  options: StepSnapshotFixtureOptions = {},
): ValidatedStepSnapshot {
  return parseStepSnapshot(createStepSnapshotInput(options), TEST_STEP_SNAPSHOT_LIMITS);
}

export function createCaptureMaterial(
  options: StepSnapshotFixtureOptions = {},
): StepSnapshotMaterial {
  const inputSchema = options.toolInputSchema ?? {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  };
  const visibleSpecs = [
    {
      name: "read_file",
      description: "Read a workspace file",
      inputSchema,
    },
  ];
  const fragmentContent = options.fragmentContent ?? "Keep changes focused.";
  return {
    model: {
      provider: "scripted",
      model: "scripted-model",
      capabilities: {
        toolCalls: true,
        parallelToolCalls: false,
        reasoningSummaries: true,
        providerOpaqueState: false,
        structuredOutput: false,
      },
      opaqueStateCompatibilityKey: null,
      parameters: options.parameters ?? { temperature: 0 },
      outputSchema: null,
    },
    tools: {
      catalogRevision: "catalog-1",
      visibleSpecsHash: options.visibleSpecsHash ?? hashCanonicalJson(visibleSpecs),
      entries: [{ name: "read_file", revision: "tool-1" }],
      visibleSpecs,
    },
    environment: {
      cwd: options.cwd ?? "/workspace",
      workspaceRoots: ["/workspace"],
      platform: "darwin",
      shell: "/bin/zsh",
      gitHead: "abc123",
    },
    context: {
      windowId: "context-1",
      itemIds: options.itemIds ?? [],
      fragments: [
        {
          key: "developer.instructions",
          role: "developer",
          priority: 100,
          content: fragmentContent,
          contentHash: options.fragmentContentHash ?? hashText(fragmentContent),
        },
      ],
      estimatedTokens: 42,
      compactionCheckpointId: null,
    },
    policyRevision: options.policyRevision ?? "policy-1",
  };
}
