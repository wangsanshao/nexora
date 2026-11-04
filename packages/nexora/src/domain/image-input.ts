import type { ArtifactReference } from "./artifacts.js";
import type { ThreadId } from "./model.js";

export interface ImageMetadata {
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
  readonly width: number;
  readonly height: number;
  readonly detail: "low";
}

export interface UserImage extends ImageMetadata {
  readonly artifact: ArtifactReference;
}

export const imageInputLimits = Object.freeze({
  maxImages: 4,
  maxImageBytes: 524_288,
  maxTotalImageBytes: 1_048_576,
  maxEncodedImageBytes: 1_398_112,
  maxDimension: 8192,
  maxPixels: 16_000_000,
  maxStructureEntries: 4096,
});

export interface ImageInputBudget {
  readonly maxImages: number;
  readonly maxImageBytes: number;
  readonly maxTotalImageBytes: number;
  readonly maxEncodedImageBytes: number;
  readonly maxImageStringBytes: number;
}

/** Counts request occurrences, not unique artifacts: repeated images are sent again. */
export function imageInputsFitBudget(sizes: readonly number[], budget: ImageInputBudget): boolean {
  return sizes.length <= Math.min(budget.maxImages, imageInputLimits.maxImages)
    && sizes.every((size) => size > 0 && size <= Math.min(budget.maxImageBytes, imageInputLimits.maxImageBytes)
      && 4 * Math.ceil(size / 3) <= budget.maxImageStringBytes)
    && sizes.reduce((total, size) => total + size, 0) <= Math.min(budget.maxTotalImageBytes, imageInputLimits.maxTotalImageBytes)
    && sizes.reduce((total, size) => total + 4 * Math.ceil(size / 3), 0) <= Math.min(budget.maxEncodedImageBytes, imageInputLimits.maxEncodedImageBytes);
}

function plainFields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError("Invalid image input object");
  }
  const names = Reflect.ownKeys(value);
  if (names.length !== keys.length || names.some((key) => typeof key !== "string" || !keys.includes(key))) {
    throw new TypeError("Invalid image input fields");
  }
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      throw new TypeError("Invalid image input fields");
    }
    result[key] = descriptor.value;
  }
  return result;
}

function metadataFields(value: Record<string, unknown>): ImageMetadata {
  const { mediaType, width, height, detail } = value;
  if (mediaType !== "image/png" && mediaType !== "image/jpeg" && mediaType !== "image/webp") {
    throw new TypeError("Unsupported image format");
  }
  if (detail !== "low") throw new TypeError("Invalid image detail");
  if (typeof width !== "number" || typeof height !== "number"
    || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width <= 0 || height <= 0 || width > imageInputLimits.maxDimension
    || height > imageInputLimits.maxDimension || width * height > imageInputLimits.maxPixels) {
    throw new RangeError("Image dimensions exceed limits");
  }
  return Object.freeze({ mediaType, width, height, detail });
}

export function parseImageMetadata(value: unknown): ImageMetadata {
  return metadataFields(plainFields(value, ["mediaType", "width", "height", "detail"]));
}

export function parseArtifactReference(value: unknown, threadId: ThreadId): ArtifactReference {
  const fields = plainFields(value, ["schemaVersion", "artifactId", "threadId", "relativePath", "hash", "sizeBytes"]);
  if (fields.schemaVersion !== 1 || fields.threadId !== threadId
    || typeof fields.hash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(fields.hash)
    || fields.artifactId !== fields.hash || typeof fields.sizeBytes !== "number"
    || !Number.isSafeInteger(fields.sizeBytes) || fields.sizeBytes < 0) {
    throw new TypeError("Invalid image artifact reference");
  }
  let encodedThread: string;
  try { encodedThread = encodeURIComponent(threadId); }
  catch { throw new TypeError("Invalid image artifact thread"); }
  const hex = fields.hash.slice(7);
  if (!encodedThread || encodedThread === "." || encodedThread === ".."
    || fields.relativePath !== `threads/${encodedThread}/artifacts/sha256/${hex.slice(0, 2)}/${hex}.bin`) {
    throw new TypeError("Invalid image artifact path");
  }
  return Object.freeze({ schemaVersion: 1, artifactId: fields.hash as ArtifactReference["artifactId"],
    threadId, relativePath: fields.relativePath as string, hash: fields.hash as ArtifactReference["hash"],
    sizeBytes: fields.sizeBytes });
}

export function parseUserImages(value: unknown, threadId: ThreadId): readonly UserImage[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new TypeError("Image inputs must be an array");
  }
  if (value.length > imageInputLimits.maxImages) throw new RangeError("Image count exceeds limit");
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) throw new TypeError("Invalid image input array");
  const images: UserImage[] = [];
  let totalBytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      throw new TypeError("Invalid image input array");
    }
    const fields = plainFields(descriptor.value, ["artifact", "mediaType", "width", "height", "detail"]);
    const artifact = parseArtifactReference(fields.artifact, threadId);
    if (artifact.sizeBytes === 0 || artifact.sizeBytes > imageInputLimits.maxImageBytes) {
      throw new RangeError("Image bytes exceed limit");
    }
    totalBytes += artifact.sizeBytes;
    if (totalBytes > imageInputLimits.maxTotalImageBytes) throw new RangeError("Image bytes exceed limit");
    images.push(Object.freeze({ artifact, ...metadataFields(fields) }));
  }
  return Object.freeze(images);
}
