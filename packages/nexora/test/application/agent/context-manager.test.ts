import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { UserImage } from "../../../src/domain/image-input.js";
import { PNG_IMAGE, JPEG_IMAGE, WEBP_IMAGE } from "../../fixtures/image-input-fixture.js";

import { ContextManager } from "../../../src/application/agent/context-manager.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import {
  modelItemId,
  samplingStepId,
  threadId,
  toolCallId,
  turnId,
  type ModelItem,
} from "../../../src/domain/model.js";
import { parseStepSnapshot } from "../../../src/domain/step-snapshot.js";
import type { ModelRequestLimits } from "../../../src/ports/model-provider.js";
import {
  createStepSnapshotInput,
  TEST_STEP_SNAPSHOT_LIMITS,
} from "../../fixtures/step-snapshot-fixture.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CALL_ID = toolCallId("call-1");

const limits: ModelRequestLimits = {
  maxInputItems: 16,
  maxImages: 4,
  maxImageBytes: 524_288,
  maxTotalImageBytes: 1_048_576,
  maxEncodedImageBytes: 1_398_112,
  maxInputBytes: 8_192,
  inputJson: {
    maxDepth: 8,
    maxArrayItems: 32,
    maxObjectEntries: 32,
    maxStringBytes: 2_048,
    maxNodes: 256,
    maxTotalBytes: 4_096,
  },
  outputJson: {
    maxDepth: 6,
    maxArrayItems: 16,
    maxObjectEntries: 16,
    maxStringBytes: 512,
    maxNodes: 128,
    maxTotalBytes: 2_048,
  },
  maxEvents: 100,
  maxEventBytes: 2_048,
  maxResponseBytes: 16_384,
  maxTextBytes: 2_048,
  maxReasoningSummaryBytes: 1_024,
  maxToolCalls: 8,
  maxToolArgumentsBytes: 1_024,
  maxOpaqueStateItems: 4,
  maxOpaqueStateBytes: 2_048,
  maxTotalOpaqueStateBytes: 4_096,
};

function itemFixtures(): ModelItem[] {
  return [
    {
      type: "user_message",
      id: modelItemId("user-1"),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      appendedRecordSequence: 1,
      text: "Read it",
    },
    {
      type: "tool_call",
      id: modelItemId("tool-call-1"),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      stepId: STEP_ID,
      appendedRecordSequence: 2,
      callId: CALL_ID,
      callIndex: 0,
      name: "read_file",
      argumentsJson: '{"path":"a.txt"}',
      argumentsHash: hashCanonicalJson({ path: "a.txt" }),
      providerItemId: "provider-item-1",
      providerCallId: "provider-call-1",
      providerOutputIndex: 0,
    },
    {
      type: "tool_output",
      id: modelItemId("tool-output-1"),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      stepId: STEP_ID,
      appendedRecordSequence: 3,
      callId: CALL_ID,
      callIndex: 0,
      status: "ok",
      output: { content: "hello" },
      outputHash: hashCanonicalJson({ content: "hello" }),
    },
  ];
}

function imageFixture(bytes = PNG_IMAGE, mediaType: UserImage["mediaType"] = "image/png"): UserImage {
  const hex = createHash("sha256").update(bytes).digest("hex");
  const hash = `sha256:${hex}` as const;
  return { mediaType, width: 1, height: 1, detail: "low", artifact: {
    schemaVersion: 1, artifactId: hash, threadId: THREAD_ID, hash, sizeBytes: bytes.length,
    relativePath: `threads/thread-1/artifacts/sha256/${hex.slice(0, 2)}/${hex}.bin`,
  } };
}

function imageRequestItems(images: readonly UserImage[]): ModelItem[] {
  return [{ ...itemFixtures()[0]!, type: "user_message", text: "Describe", images } as ModelItem];
}

function imageSnapshot(items: readonly ModelItem[], imageInput = true) {
  const source = createStepSnapshotInput({ itemIds: items.map((item) => item.id) });
  return parseStepSnapshot({ ...source, model: { ...source.model, capabilities: { ...source.model.capabilities, imageInput } } }, TEST_STEP_SNAPSHOT_LIMITS);
}

const imageLimits: ModelRequestLimits = { ...limits, inputJson: { ...limits.inputJson, maxStringBytes: 1_048_576 } };

describe("ContextManager", () => {
  it.each([{ bytes: PNG_IMAGE, mediaType: "image/png" }, { bytes: JPEG_IMAGE, mediaType: "image/jpeg" }, { bytes: WEBP_IMAGE, mediaType: "image/webp" }] as const)("resolves validated $mediaType bytes into owned inline input", async ({ bytes, mediaType }) => {
    const image = imageFixture(bytes, mediaType);
    const items = imageRequestItems([image]);
    const snapshot = imageSnapshot(items);
    const manager = new ContextManager({ limits: imageLimits, threadId: THREAD_ID, artifactStore: { read: () => bytes } });
    expect(() => manager.buildModelRequest({ snapshot, modelItems: items })).toThrow(/resolution/);
    const request = await manager.prepareModelRequest({ snapshot, modelItems: items }, new AbortController().signal);
    expect(request.input[0]).toEqual({ type: "user_message", itemId: items[0]!.id, text: "Describe", images: [{ mediaType, width: 1, height: 1, detail: "low", sizeBytes: bytes.length, base64: bytes.toString("base64") }] });
    expect(Object.isFrozen(request.input[0])).toBe(true);
    expect(JSON.stringify(request.input)).not.toContain("artifact");
    expect(JSON.stringify(request.input)).not.toContain("relativePath");
  });

  it("captures selected descriptors/text before await and reads repeated references once", async () => {
    const image = imageFixture();
    const items = imageRequestItems([image, image]);
    const ignored = { ...items[0]!, id: modelItemId("ignored"), images: [imageFixture(JPEG_IMAGE, "image/jpeg")] } as ModelItem;
    let reads = 0;
    let release!: (bytes: Uint8Array) => void;
    const pending = new Promise<Uint8Array>((resolve) => { release = resolve; });
    const manager = new ContextManager({ limits: imageLimits, threadId: THREAD_ID, artifactStore: { read: () => { reads += 1; return pending; } } });
    const requestPromise = manager.prepareModelRequest({ snapshot: imageSnapshot(items), modelItems: [...items, ignored] }, new AbortController().signal);
    (image as { width: number }).width = 2;
    (image.artifact as { relativePath: string }).relativePath = "mutated";
    (items[0] as { text: string }).text = "mutated";
    release(PNG_IMAGE);
    const request = await requestPromise;
    expect(reads).toBe(1);
    expect(request.input).toHaveLength(1);
    expect(request.input[0]).toMatchObject({ text: "Describe", images: [{ width: 1 }, { width: 1 }] });
  });

  it("rejects capability, per-image/count/total/thread limits before artifact IO", async () => {
    const image = imageFixture();
    const items = imageRequestItems([image, image]);
    let reads = 0;
    const artifactStore = { read: () => { reads += 1; return PNG_IMAGE; } };
    const signal = new AbortController().signal;
    await expect(new ContextManager({ limits: imageLimits, artifactStore }).prepareModelRequest({ snapshot: imageSnapshot(items, false), modelItems: items }, signal)).rejects.toThrow(/imageInput/);
    for (const overrides of [{ maxImages: 1 }, { maxImageBytes: image.artifact.sizeBytes - 1 }, { maxTotalImageBytes: image.artifact.sizeBytes }, { maxEncodedImageBytes: 1 }]) {
      await expect(new ContextManager({ limits: { ...imageLimits, ...overrides }, artifactStore }).prepareModelRequest({ snapshot: imageSnapshot(items), modelItems: items }, signal)).rejects.toThrow(/limits/);
    }
    await expect(new ContextManager({ limits: imageLimits, threadId: threadId("other"), artifactStore }).prepareModelRequest({ snapshot: imageSnapshot(items), modelItems: items }, signal)).rejects.toThrow(/thread/);
    expect(reads).toBe(0);
  });

  it("rejects size/hash/sniffed descriptor mismatches and observes abort after read", async () => {
    const image = imageFixture();
    const items = imageRequestItems([image]);
    const input = { snapshot: imageSnapshot(items), modelItems: items };
    for (const bytes of [PNG_IMAGE.subarray(1), Buffer.alloc(PNG_IMAGE.length)]) {
      await expect(new ContextManager({ limits: imageLimits, artifactStore: { read: () => bytes } }).prepareModelRequest(input, new AbortController().signal)).rejects.toThrow(/mismatch/);
    }
    const wrongMetadata = imageRequestItems([{ ...image, width: 2 }]);
    await expect(new ContextManager({ limits: imageLimits, artifactStore: { read: () => PNG_IMAGE } }).prepareModelRequest({ snapshot: imageSnapshot(wrongMetadata), modelItems: wrongMetadata }, new AbortController().signal)).rejects.toThrow(/metadata mismatch/);
    const controller = new AbortController();
    await expect(new ContextManager({ limits: imageLimits, artifactStore: { read: () => { controller.abort(new Error("stop")); return PNG_IMAGE; } } }).prepareModelRequest(input, controller.signal)).rejects.toThrow("stop");
  });

  it("builds ModelRequest input exactly in snapshot context order", () => {
    const items = itemFixtures();
    const snapshot = parseStepSnapshot(
      createStepSnapshotInput({ itemIds: items.map(({ id }) => id) }),
      TEST_STEP_SNAPSHOT_LIMITS,
    );

    const request = new ContextManager({ limits }).buildModelRequest({ snapshot, modelItems: items });

    expect(request.input.map(({ itemId }) => itemId)).toEqual(items.map(({ id }) => id));
    expect(request.input.map(({ type }) => type)).toEqual(["user_message", "tool_call", "tool_output"]);
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.input)).toBe(true);
  });

  it("fails closed when a snapshot references a missing item", () => {
    const snapshot = parseStepSnapshot(
      createStepSnapshotInput({ itemIds: [modelItemId("missing")] }),
      TEST_STEP_SNAPSHOT_LIMITS,
    );

    expect(() =>
      new ContextManager({ limits }).buildModelRequest({ snapshot, modelItems: itemFixtures() }),
    ).toThrow("StepSnapshot references missing ModelItem missing");
  });

  it("rejects opaque state incompatible with the snapshot model", () => {
    const opaque: ModelItem = {
      type: "provider_opaque_state",
      id: modelItemId("opaque-1"),
      threadId: THREAD_ID,
      turnId: TURN_ID,
      stepId: STEP_ID,
      appendedRecordSequence: 1,
      providerItemId: "provider-item-1",
      provider: "other",
      compatibilityKey: "other:v1",
      payloadVersion: 1,
      payload: { cursor: "x" },
    };
    const source = createStepSnapshotInput({ itemIds: [opaque.id] });
    const snapshot = parseStepSnapshot(
      {
        ...source,
        model: {
          ...source.model,
          capabilities: { ...source.model.capabilities, providerOpaqueState: true },
          opaqueStateCompatibilityKey: "scripted-model:v1",
        },
      },
      TEST_STEP_SNAPSHOT_LIMITS,
    );

    expect(() =>
      new ContextManager({ limits }).buildModelRequest({ snapshot, modelItems: [opaque] }),
    ).toThrow("Provider opaque state is incompatible with the StepSnapshot model");
  });
});
