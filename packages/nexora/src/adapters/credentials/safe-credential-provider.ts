import {
  CredentialProviderError,
  type CredentialProvider,
  type CredentialRef,
  type CredentialStatus,
} from "../../ports/credential-provider.js";

export interface SafeCredentialProviderOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly injected?: string | ((signal: AbortSignal) => string | Promise<string>);
  readonly timeoutMs?: number;
}

export const defaultCredentialTimeoutMs = 5_000;

export class SafeCredentialProvider implements CredentialProvider {
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #injected: SafeCredentialProviderOptions["injected"];
  readonly #timeoutMs: number;

  constructor(options: SafeCredentialProviderOptions = {}) {
    const timeoutMs = options.timeoutMs ?? defaultCredentialTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new CredentialProviderError("invalid");
    }
    this.#env = options.env ?? process.env;
    this.#injected = options.injected;
    this.#timeoutMs = timeoutMs;
  }

  status(ref: CredentialRef): CredentialStatus {
    assertRef(ref);
    const source = this.#injected !== undefined ? "injected" : this.#env.OPENAI_API_KEY !== undefined ? "environment" : "none";
    const candidate = this.#injected !== undefined ? this.#injected : this.#env.OPENAI_API_KEY;
    return Object.freeze({
      source,
      status: typeof candidate === "function" ? "available" : credentialStatus(candidate),
      keychain: "unavailable",
    });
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
        const configured = this.#injected !== undefined ? this.#injected : this.#env.OPENAI_API_KEY;
        resolve(typeof configured === "function" ? configured(source.signal) : configured);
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
}

function assertRef(ref: CredentialRef): void {
  if (ref !== "openai") throw new CredentialProviderError("unavailable");
}

function credentialStatus(value: unknown): CredentialStatus["status"] {
  if (value === undefined || value === "") return "missing";
  if (typeof value !== "string" || value.length > 8_192 || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    return "invalid";
  }
  return "available";
}
