export type CredentialRef = "openai";

export type KeychainBackend = "macos-security" | "unavailable";

export interface CredentialStatus {
  readonly source: "injected" | "environment" | "keychain" | "none";
  /** `available` means locally configured, never remotely verified. */
  readonly status: "available" | "missing" | "invalid";
  readonly keychain: KeychainBackend;
}

/**
 * Optional OS credential store. `status` reports local availability only and
 * must not read the secret or prompt; `resolve` is bounded by the caller's
 * deadline and owns killing any helper process it started.
 */
export interface CredentialFallback {
  readonly backend: KeychainBackend;
  status(ref: CredentialRef): { readonly status: "available" | "missing" | "unavailable" };
  resolve(ref: CredentialRef, signal: AbortSignal): Promise<string>;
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
