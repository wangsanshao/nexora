export type CredentialRef = "openai";

export interface CredentialStatus {
  readonly source: "injected" | "environment" | "none";
  /** `available` means locally configured, never remotely verified. */
  readonly status: "available" | "missing" | "invalid";
  readonly keychain: "unavailable";
}

export interface CredentialProvider {
  /** Reports local configuration only; must not resolve a secret or prompt. */
  status(ref: CredentialRef): CredentialStatus;
  resolve(ref: CredentialRef, signal: AbortSignal): Promise<string>;
}

export type CredentialProviderErrorCode =
  | "missing"
  | "unavailable"
  | "interaction_required"
  | "denied"
  | "timeout"
  | "invalid"
  | "candidate_failure"
  | "aborted";

const errorCodes = new Set<CredentialProviderErrorCode>([
  "missing", "unavailable", "interaction_required", "denied", "timeout", "invalid", "candidate_failure", "aborted",
]);

export class CredentialProviderError extends Error {
  readonly code: CredentialProviderErrorCode;

  constructor(code: CredentialProviderErrorCode) {
    const safeCode = errorCodes.has(code) ? code : "candidate_failure";
    super(`Credential resolution failed: ${safeCode}`);
    this.name = "CredentialProviderError";
    this.code = safeCode;
    Object.freeze(this);
  }
}
