import {
  CredentialProviderError,
  credentialEnvName,
  isCredentialRef,
  type CredentialFallback,
  type CredentialProvider,
  type CredentialRef,
  type CredentialStatus,
} from "../../ports/credential-provider.js";

export interface SafeCredentialProviderOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Per-provider environment variable names; defaults to `<REF>_API_KEY`. */
  readonly envNames?: Readonly<Record<string, string>>;
  readonly injected?: string | ((signal: AbortSignal) => string | Promise<string>);
  /** Used only when neither explicit injection nor the environment provides a key. */
  readonly fallback?: CredentialFallback;
  readonly timeoutMs?: number;
}

export const defaultCredentialTimeoutMs = 5_000;

export class SafeCredentialProvider implements CredentialProvider {
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #injected: SafeCredentialProviderOptions["injected"];
  readonly #fallback: CredentialFallback | undefined;
  readonly #timeoutMs: number;
  readonly #envNames: Readonly<Record<string, string>>;

  constructor(options: SafeCredentialProviderOptions = {}) {
    const timeoutMs = options.timeoutMs ?? defaultCredentialTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new CredentialProviderError("invalid");
    }
    this.#env = options.env ?? process.env;
    this.#injected = options.injected;
    this.#fallback = options.fallback;
    this.#timeoutMs = timeoutMs;
    this.#envNames = options.envNames ?? {};
  }

  status(ref: CredentialRef): CredentialStatus {
    assertRef(ref);
    const keychain = this.#fallback?.backend ?? "unavailable";
    if (this.#injected !== undefined) {
      return Object.freeze({
        source: "injected" as const,
        status: typeof this.#injected === "function" ? "available" : credentialStatus(this.#injected),
        keychain,
      });
    }
    const environment = this.#env[this.#envName(ref)];
    if (environment !== undefined) {
      return Object.freeze({ source: "environment" as const, status: credentialStatus(environment), keychain });
    }
    // A keychain item is not probed here: status never reads the secret.
    if (this.#fallback?.status(ref).status === "available") {
      return Object.freeze({ source: "keychain" as const, status: "available", keychain });
    }
    return Object.freeze({ source: "none" as const, status: "missing", keychain });
  }

  async resolve(ref: CredentialRef, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new CredentialProviderError("aborted");
    assertRef(ref);
    const source = new AbortController();
    let boundaryFailure: CredentialProviderError | undefined;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const boundary = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          boundaryFailure = new CredentialProviderError("aborted");
          source.abort(boundaryFailure);
          reject(boundaryFailure);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          boundaryFailure = new CredentialProviderError("timeout");
          source.abort(boundaryFailure);
          reject(boundaryFailure);
        }, this.#timeoutMs);
      });
      const candidate = new Promise<unknown>((resolve) => {
        const configured = this.#injected !== undefined ? this.#injected : this.#env[this.#envName(ref)];
        if (configured !== undefined) {
          resolve(typeof configured === "function" ? configured(source.signal) : configured);
          return;
        }
        // The environment never falls back to the keychain: a broken explicit
        // configuration must not silently switch credential sources.
        resolve(this.#fallback === undefined ? undefined : this.#fallback.resolve(ref, source.signal));
      });
      const value = await Promise.race([candidate, boundary]);
      if (signal.aborted) throw new CredentialProviderError("aborted");
      if (boundaryFailure !== undefined) throw boundaryFailure;
      const status = credentialStatus(value);
      if (status !== "available") throw new CredentialProviderError(status);
      return value as string;
    } catch (error) {
      if (signal.aborted) throw new CredentialProviderError("aborted");
      throw new CredentialProviderError(boundaryFailure?.code ?? (error instanceof CredentialProviderError ? error.code : "candidate_failure"));
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  #envName(ref: CredentialRef): string {
    return this.#envNames[ref] ?? credentialEnvName(ref);
  }
}

function assertRef(ref: CredentialRef): void {
  if (!isCredentialRef(ref)) throw new CredentialProviderError("unavailable");
}

function credentialStatus(value: unknown): CredentialStatus["status"] {
  if (value === undefined || value === "") return "missing";
  if (typeof value !== "string" || value.length > 8_192 || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    return "invalid";
  }
  return "available";
}
