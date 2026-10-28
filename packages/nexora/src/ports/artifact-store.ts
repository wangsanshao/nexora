import type { ArtifactHash, ArtifactId, ArtifactReference } from "../domain/artifacts.js";
import type { ThreadId } from "../domain/model.js";
import type { Awaitable } from "./thread-journal.js";

export type { ArtifactHash, ArtifactId, ArtifactReference };

export interface ArtifactPutRequest {
  readonly threadId: ThreadId;
  readonly content: Uint8Array;
  readonly expectedHash?: ArtifactHash;
}

export interface ArtifactVerifyResult {
  readonly reference: ArtifactReference;
  readonly verified: true;
}

export interface ArtifactOrphanScanRequest {
  readonly threadId: ThreadId;
  readonly referencedArtifacts: readonly ArtifactReference[];
}

export interface ArtifactOrphanScanReport {
  readonly totalArtifactsScanned: number;
  readonly totalArtifactBytes: number;
  readonly orphanArtifacts: readonly ArtifactReference[];
  readonly orphanBytes: number;
  readonly temporaryArtifacts: readonly string[];
  readonly temporaryBytes: number;
}

export class ArtifactStoreLimitError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ArtifactStoreLimitError";
  }
}

export class ArtifactStoreBusyError extends Error {
  constructor(message = "Artifact store quota mutation is already locked", options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ArtifactStoreBusyError";
  }
}

export class ArtifactStoreTerminalFailureError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "ArtifactStoreTerminalFailureError";
  }
}

export interface ArtifactStore {
  put(request: ArtifactPutRequest, signal?: AbortSignal): Awaitable<ArtifactReference>;
  read(reference: ArtifactReference, signal?: AbortSignal): Awaitable<Uint8Array>;
  verify(reference: ArtifactReference, signal?: AbortSignal): Awaitable<ArtifactVerifyResult>;
  scanOrphans(request: ArtifactOrphanScanRequest, signal?: AbortSignal): Awaitable<ArtifactOrphanScanReport>;
}
