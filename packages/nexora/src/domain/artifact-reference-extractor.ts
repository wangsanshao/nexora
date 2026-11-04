import type { ArtifactReference } from "./artifacts.js";
import { parseArtifactReference, parseUserImages } from "./image-input.js";
import { DomainRecordError } from "./model.js";
import type { ThreadRecord } from "./records.js";

export function recordContainsImages(record: ThreadRecord): boolean {
  const payload = record.payload;
  return (payload.type === "turn.steerQueued" || payload.type === "modelItem.appended")
    && payload.item.itemType === "user_message"
    && Object.hasOwn(payload.item, "images");
}

export function artifactReferencesInRecord(record: ThreadRecord): readonly ArtifactReference[] {
  const payload = record.payload;
  try {
    if (payload.type === "artifact.referenced") {
      return [parseArtifactReference(payload.reference, record.threadId)];
    }
    if ((payload.type === "turn.steerQueued" || payload.type === "modelItem.appended")
      && payload.item.itemType === "user_message") {
      if (payload.item.threadId !== record.threadId) throw new TypeError("Invalid image thread");
      return parseUserImages(payload.item.images, record.threadId).map((image) => image.artifact);
    }
    return [];
  } catch {
    throw new DomainRecordError("Invalid ArtifactReference in record");
  }
}

export function artifactReferencesInRecords(records: readonly ThreadRecord[]): readonly ArtifactReference[] {
  const references = new Map<string, ArtifactReference>();
  let threadId: ThreadRecord["threadId"] | undefined;
  for (const record of records) {
    if (threadId !== undefined && record.threadId !== threadId) {
      throw new DomainRecordError("Artifact records belong to different Threads");
    }
    threadId = record.threadId;
    for (const reference of artifactReferencesInRecord(record)) {
      const existing = references.get(reference.artifactId);
      if (existing && (existing.threadId !== reference.threadId || existing.hash !== reference.hash
        || existing.relativePath !== reference.relativePath || existing.sizeBytes !== reference.sizeBytes
        || existing.schemaVersion !== reference.schemaVersion)) {
        throw new DomainRecordError("Conflicting ArtifactReference in records");
      }
      references.set(reference.artifactId, reference);
    }
  }
  return [...references.values()];
}
