import { createHash } from "node:crypto";

import { imageInputsFitBudget, parseUserImages, type UserImage } from "../../domain/image-input.js";
import { cloneJsonValue } from "../../domain/json-value.js";
import type { ModelItem, ThreadId } from "../../domain/model.js";
import type { ValidatedStepSnapshot } from "../../domain/step-snapshot.js";
import type { ArtifactStore } from "../../ports/artifact-store.js";
import {
  createModelRequest,
  type ModelInputImage,
  type ModelInputItem,
  type ModelRequest,
  type ModelRequestLimits,
} from "../../ports/model-provider.js";
import { inspectImage } from "./image-input.js";

export interface ContextManagerOptions {
  readonly limits: ModelRequestLimits;
  readonly artifactStore?: Pick<ArtifactStore, "read">;
  readonly threadId?: ThreadId;
}

export interface BuildModelRequestInput {
  readonly snapshot: ValidatedStepSnapshot;
  readonly modelItems: readonly ModelItem[];
}

export class ContextManager {
  readonly #limits: ModelRequestLimits;
  readonly #artifactStore: Pick<ArtifactStore, "read"> | undefined;
  readonly #threadId: ThreadId | undefined;

  constructor(options: ContextManagerOptions) {
    this.#limits = options.limits;
    this.#artifactStore = options.artifactStore;
    this.#threadId = options.threadId;
  }

  buildModelRequest({ snapshot, modelItems }: BuildModelRequestInput): ModelRequest {
    const input = selectItems(snapshot, modelItems).map((item) => {
      if (item.type === "user_message" && item.images !== undefined) {
        throw new TypeError("Canonical image input requires prepareModelRequest artifact resolution");
      }
      return modelItemToInputItem(item, snapshot);
    });
    return createModelRequest({ snapshot, input, limits: this.#limits });
  }

  async prepareModelRequest({ snapshot, modelItems }: BuildModelRequestInput, signal: AbortSignal): Promise<ModelRequest> {
    signal.throwIfAborted();
    const selected = selectItems(snapshot, modelItems);
    // Capture and validate all descriptors and ordinary input before the first await.
    const descriptors = selected.map((item) => {
      if (item.type !== "user_message" || item.images === undefined) return undefined;
      if (this.#threadId !== undefined && item.threadId !== this.#threadId) {
        throw new TypeError("Image input does not belong to the ContextManager thread");
      }
      return parseUserImages(item.images, this.#threadId ?? item.threadId);
    });
    const baseRequest = createModelRequest({
      snapshot,
      input: selected.map((item) => modelItemToInputItem(item, snapshot)),
      limits: this.#limits,
    });
    const limits = baseRequest.limits;
    const images = descriptors.flatMap((images) => images ?? []);
    if (images.length === 0) return baseRequest;
    if (snapshot.model.capabilities.imageInput !== true) throw new TypeError("Model does not support imageInput");
    if (!this.#artifactStore) throw new TypeError("Image input requires an artifact store");
    if (!imageInputsFitBudget(images.map((image) => image.artifact.sizeBytes), {
      ...limits, maxImageStringBytes: limits.inputJson.maxStringBytes,
    })) {
      throw new RangeError("Image input exceeds request limits");
    }
    cloneJsonValue(baseRequest.input.map((item, index) => {
      const images = descriptors[index];
      return item.type === "user_message" && images ? { ...item, images: images.map(({ mediaType, width, height, detail, artifact }) => ({ mediaType, width, height, detail, sizeBytes: artifact.sizeBytes, base64: "" })) } : item;
    }), { ...limits.inputJson, maxTotalBytes: Math.min(limits.inputJson.maxTotalBytes, limits.maxInputBytes) });
    const resolved = new Map<string, ModelInputImage>();
    for (const image of images) {
      signal.throwIfAborted();
      const key = JSON.stringify(image.artifact);
      if (resolved.has(key)) {
        assertImageMetadata(image, resolved.get(key)!);
        continue;
      }
      const rawBytes = await this.#artifactStore.read(image.artifact, signal);
      signal.throwIfAborted();
      if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength !== image.artifact.sizeBytes) throw new TypeError("Image artifact size mismatch");
      const bytes = Uint8Array.from(rawBytes);
      const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      if (hash !== image.artifact.hash) throw new TypeError("Image artifact hash mismatch");
      const metadata = inspectImage(bytes);
      assertImageMetadata(image, metadata);
      resolved.set(key, { ...metadata, sizeBytes: bytes.byteLength, base64: Buffer.from(bytes).toString("base64") });
    }
    signal.throwIfAborted();
    const input = baseRequest.input.map((item, index) => {
      const images = descriptors[index];
      return item.type === "user_message" && images
        ? { ...item, images: images.map((image) => resolved.get(JSON.stringify(image.artifact))!) }
        : item;
    });
    return createModelRequest({ snapshot, input, limits });
  }
}

function assertImageMetadata(expected: UserImage, actual: Pick<UserImage, "mediaType" | "width" | "height" | "detail">): void {
  if (expected.mediaType !== actual.mediaType || expected.width !== actual.width ||
      expected.height !== actual.height || expected.detail !== actual.detail) {
    throw new TypeError("Image artifact metadata mismatch");
  }
}

function selectItems(snapshot: ValidatedStepSnapshot, modelItems: readonly ModelItem[]): readonly ModelItem[] {
  const itemsById = new Map(modelItems.map((item) => [item.id, item]));
  return snapshot.context.itemIds.map((itemId) => {
    const item = itemsById.get(itemId);
    if (!item) throw new TypeError(`StepSnapshot references missing ModelItem ${itemId}`);
    return item;
  });
}

function modelItemToInputItem(item: ModelItem, snapshot: ValidatedStepSnapshot): ModelInputItem {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning_summary":
      return { type: item.type, itemId: item.id, text: item.text };
    case "tool_call":
      return {
        type: item.type,
        itemId: item.id,
        callId: item.callId,
        callIndex: item.callIndex,
        name: item.name,
        argumentsJson: item.argumentsJson,
      };
    case "tool_output":
      return {
        type: item.type,
        itemId: item.id,
        callId: item.callId,
        status: item.status,
        output: item.output,
      };
    case "provider_opaque_state":
      if (
        !snapshot.model.capabilities.providerOpaqueState ||
        item.provider !== snapshot.model.provider ||
        item.compatibilityKey !== snapshot.model.opaqueStateCompatibilityKey
      ) {
        throw new TypeError("Provider opaque state is incompatible with the StepSnapshot model");
      }
      return {
        type: item.type,
        itemId: item.id,
        providerItemId: item.providerItemId,
        provider: item.provider,
        compatibilityKey: item.compatibilityKey,
        payloadVersion: item.payloadVersion,
        payload: item.payload,
      };
  }
}
