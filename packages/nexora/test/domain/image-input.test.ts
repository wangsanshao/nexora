import { describe, expect, it } from "vitest";
import { threadCommandToRecordPayload } from "../../src/application/actor/thread-command.js";
import { artifactReferencesInRecord, artifactReferencesInRecords } from "../../src/domain/artifact-reference-extractor.js";
import { computeCompactionBaselineHash, computeCompactionCheckpointId } from "../../src/domain/compaction.js";
import { imageInputLimits, imageInputsFitBudget, parseImageMetadata, parseUserImages, type UserImage } from "../../src/domain/image-input.js";
import { checkThreadInvariants } from "../../src/domain/invariants.js";
import { modelItemId, threadId, turnId } from "../../src/domain/model.js";
import { toModelItemRecordData } from "../../src/domain/records.js";
import { replayThread, ThreadRecordReducer } from "../../src/domain/reducer.js";
import { createRecordFactory, FIXTURE_THREAD_ID } from "./record-fixture.js";

const hash = `sha256:${"a".repeat(64)}` as const;
function image(): UserImage {
  return { artifact: { schemaVersion: 1, artifactId: hash, hash, threadId: FIXTURE_THREAD_ID,
    relativePath: `threads/thread-1/artifacts/sha256/aa/${"a".repeat(64)}.bin`, sizeBytes: 69 },
  mediaType: "image/png", width: 1, height: 1, detail: "low" };
}
function item(images?: readonly UserImage[]) {
  return { itemType: "user_message" as const, itemId: modelItemId("user-1"), threadId: FIXTURE_THREAD_ID,
    turnId: turnId("turn-1"), text: "Describe this", ...(images === undefined ? {} : { images }) };
}
function initial() {
  const factory = createRecordFactory();
  const records = [factory.record({ type: "thread.created", configRevision: "config-1" }),
    factory.record({ type: "turn.queued", turnId: turnId("turn-1") })];
  return { factory, records };
}

describe("canonical image input", () => {
  it("shares hard request budgets for count, raw and encoded occurrences", () => {
    const budget = { ...imageInputLimits, maxImageStringBytes: 1_048_576 };
    expect(imageInputsFitBudget([], budget)).toBe(true);
    expect(imageInputsFitBudget([69], budget)).toBe(true);
    expect(imageInputsFitBudget([69, 69, 69, 69, 69], budget)).toBe(false);
    expect(imageInputsFitBudget([69], { ...budget, maxImageBytes: 68 })).toBe(false);
    expect(imageInputsFitBudget([69, 69], { ...budget, maxTotalImageBytes: 137 })).toBe(false);
    expect(imageInputsFitBudget([69, 69], { ...budget, maxEncodedImageBytes: 183 })).toBe(false);
    expect(imageInputsFitBudget([69], { ...budget, maxImageStringBytes: 91 })).toBe(false);
    expect(imageInputsFitBudget([imageInputLimits.maxImageBytes + 1], { ...budget, maxImageBytes: 1_048_576 })).toBe(false);
  });
  it("owns and freezes descriptions without changing old empty shape", () => {
    const source = image();
    const parsed = parseUserImages([source], FIXTURE_THREAD_ID);
    expect(parsed).toEqual([source]);
    expect(parsed[0]).not.toBe(source);
    expect(parsed[0]!.artifact).not.toBe(source.artifact);
    expect(Object.isFrozen(parsed[0]!.artifact)).toBe(true);
    expect(threadCommandToRecordPayload({ type: "modelItem.append", item: item([]) }))
      .toEqual({ type: "modelItem.appended", item: item() });
    expect(parseUserImages(undefined, FIXTURE_THREAD_ID)).toEqual([]);
  });

  it.each([
    { ...image(), url: "secret" }, { ...image(), content: new Uint8Array() },
    { ...image(), width: 0 }, { ...image(), width: 8193 }, { ...image(), width: 4001, height: 4000 },
    { ...image(), detail: "auto" }, { ...image(), mediaType: "image/gif" },
    { ...image(), artifact: { ...image().artifact, sizeBytes: 0 } },
    { ...image(), artifact: { ...image().artifact, sizeBytes: 524289 } },
    { ...image(), artifact: { ...image().artifact, threadId: threadId("other") } },
    { ...image(), artifact: { ...image().artifact, relativePath: "../secret" } },
    { ...image(), artifact: { ...image().artifact, hash: `sha256:${"A".repeat(64)}` } },
    { ...image(), artifact: { ...image().artifact, extra: true } },
    Object.create({ ...image() }),
  ])("rejects noncanonical image descriptions", (value) => {
    expect(() => parseUserImages([value], FIXTURE_THREAD_ID)).toThrow();
  });

  it("rejects accessors, symbols, sparse arrays and excess aggregate before ownership", () => {
    let calls = 0;
    const accessor = { ...image(), get width() { calls += 1; return 1; } };
    expect(() => parseUserImages([accessor], FIXTURE_THREAD_ID)).toThrow();
    expect(calls).toBe(0);
    const values = [image()];
    Object.defineProperty(values, "0", { get() { calls += 1; return image(); } });
    expect(() => parseUserImages(values, FIXTURE_THREAD_ID)).toThrow();
    expect(calls).toBe(0);
    expect(() => parseUserImages([{ ...image(), [Symbol("hidden")]: true }], FIXTURE_THREAD_ID)).toThrow();
    expect(() => parseUserImages(new Array(1), FIXTURE_THREAD_ID)).toThrow();
    expect(() => parseUserImages(Array.from({ length: 5 }, image), FIXTURE_THREAD_ID)).toThrow();
    const large = { ...image(), artifact: { ...image().artifact, sizeBytes: imageInputLimits.maxImageBytes } };
    expect(parseUserImages([large, large], FIXTURE_THREAD_ID)).toHaveLength(2);
    expect(() => parseUserImages([large, large, image()], FIXTURE_THREAD_ID)).toThrow();
    expect(() => parseImageMetadata({ mediaType: "image/png", width: 1, height: 1, detail: "low", extra: true })).toThrow();
  });

  it.each(["modelItem.appended", "turn.steerQueued"] as const)("collects image artifacts atomically from %s", (type) => {
    const { factory, records } = initial();
    const user = item([image(), image()]);
    const record = factory.record(type === "modelItem.appended" ? { type, item: user }
      : { type, turnId: user.turnId, item: user });
    const state = replayThread([...records, record]);
    expect(state.artifactReferences).toEqual([image().artifact]);
    expect(state.modelItems[0]).toMatchObject({ images: [image(), image()] });
    expect(toModelItemRecordData(state.modelItems[0]!)).toEqual(user);
    expect(artifactReferencesInRecord(record)).toEqual([image().artifact, image().artifact]);
    expect(artifactReferencesInRecords([...records, record])).toEqual([image().artifact]);
  });

  it("rejects an entire image record before mutating item, sequence, artifacts or pending steers", () => {
    const { factory, records } = initial();
    const reducer = new ThreadRecordReducer();
    records.forEach((record) => reducer.apply(record));
    const before = reducer.state();
    const record = factory.record({ type: "turn.steerQueued", turnId: turnId("turn-1"),
      item: item([image(), { ...image(), artifact: { ...image().artifact, sizeBytes: 70 } }]) });
    expect(() => reducer.apply(record)).toThrow("Conflicting ArtifactReference");
    expect(reducer.state()).toEqual(before);
    expect(() => artifactReferencesInRecords([record, factory.record({ type: "artifact.referenced", reference: image().artifact })])).toThrow("Conflicting");
    const invalid = { ...record, payload: { type: "turn.steerQueued" as const, turnId: turnId("turn-1"),
      item: item([image(), { ...image(), width: 0 }]) } };
    expect(() => reducer.apply(invalid)).toThrow("Invalid user image");
    expect(reducer.state()).toEqual(before);
    reducer.apply({ ...record, payload: { type: "turn.steerQueued", turnId: turnId("turn-1"), item: item([image()]) } });
    expect(reducer.state().pendingSteers).toHaveLength(1);
  });

  it("deduplicates prior consistent references and rejects cross-thread extraction", () => {
    const { factory, records } = initial();
    const artifact = factory.record({ type: "artifact.referenced", reference: image().artifact });
    const user = factory.record({ type: "modelItem.appended", item: item([image()]) });
    expect(replayThread([...records, artifact, user]).artifactReferences).toEqual([image().artifact]);
    expect(artifactReferencesInRecords([artifact, user])).toEqual([image().artifact]);
    expect(() => artifactReferencesInRecords([user, { ...artifact, threadId: threadId("other") }])).toThrow();
    expect(() => artifactReferencesInRecord({ ...user, threadId: threadId("other") })).toThrow();
  });

  it("ignores artifact-like tool values and retains references after compaction", () => {
    const { factory, records } = initial();
    const user = factory.record({ type: "modelItem.appended", item: item([image()]) });
    const retained = factory.record({ type: "modelItem.appended", item: { ...item(), itemId: modelItemId("user-2") } });
    const tokenAccounting = { estimatedTokensBefore: 10, estimatedTokensAfter: 1, targetTokens: 5 };
    const partition = { sourceRecordSequence: 4, retainedItemIds: [modelItemId("user-2")], droppedItemIds: [modelItemId("user-1")],
      summarySha256: null, tokenAccounting };
    const checkpoint = { checkpointId: computeCompactionCheckpointId({ threadId: FIXTURE_THREAD_ID,
      sourceRecordSequence: 4, strategy: "drop_oldest", retainedItemIds: partition.retainedItemIds, summarySha256: null }),
    previousCheckpointId: null, reason: "manual" as const, phase: "pre_turn" as const,
    sourceRecordSequence: 4, retainedItemIds: partition.retainedItemIds, droppedItemIds: partition.droppedItemIds,
    baselineHash: computeCompactionBaselineHash(partition), strategy: "drop_oldest" as const,
    summary: null, tokenAccounting };
    const compacted = factory.record({ type: "context.compacted", checkpoint });
    const state = replayThread([...records, user, retained, compacted]);
    expect(state.artifactReferences).toEqual([image().artifact]);
    expect(state.modelItems[0]).toMatchObject({ images: [image()] });
    expect(checkThreadInvariants({ ...state, artifactReferences: [] })).toContainEqual({
      code: "modelItem.missingImageArtifact", message: "User image must have a consistent ArtifactReference" });
    expect(artifactReferencesInRecord(factory.record({ type: "modelItem.appended", item: {
      itemType: "provider_opaque_state", itemId: modelItemId("opaque"), threadId: FIXTURE_THREAD_ID,
      turnId: turnId("turn-1"), stepId: "step" as never, providerItemId: "provider", provider: "fake",
      compatibilityKey: "key", payloadVersion: 1, payload: { artifact: { ...image().artifact } },
    } }))).toEqual([]);
  });

  it("replays legacy text-only records without adding image fields", () => {
    const { factory, records } = initial();
    const state = replayThread([...records, factory.record({ type: "modelItem.appended", item: item() })]);
    expect(state.modelItems[0]).not.toHaveProperty("images");
    expect(toModelItemRecordData(state.modelItems[0]!)).toEqual(item());
    expect(state.artifactReferences).toEqual([]);
  });
});
