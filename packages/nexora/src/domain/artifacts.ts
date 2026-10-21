import type { ThreadId } from "./model.js";

export type ArtifactHash = `sha256:${string}`;
export type ArtifactId = ArtifactHash;

export interface ArtifactReference {
  readonly schemaVersion: 1;
  readonly artifactId: ArtifactId;
  readonly threadId: ThreadId;
  readonly relativePath: string;
  readonly hash: ArtifactHash;
  readonly sizeBytes: number;
}
