/** A provider name from configuration; each provider owns one credential. */
export type CredentialRef = string;

const credentialRefPattern = /^[a-z][a-z0-9_-]{0,31}$/u;

export function isCredentialRef(value: unknown): value is CredentialRef {
  return typeof value === "string" && credentialRefPattern.test(value);
}

/**
 * Default environment variable for a provider: `openai` -> `OPENAI_API_KEY`.
 * A configuration may name a different variable; this is only the fallback.
 */
export function credentialEnvName(ref: CredentialRef): string {
  return `${ref.toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}_API_KEY`;
}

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
