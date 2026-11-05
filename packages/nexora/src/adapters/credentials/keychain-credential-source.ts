import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

import {
  CredentialProviderError,
  isCredentialRef,
  type CredentialFallback,
  type CredentialRef,
  type KeychainBackend,
} from "../../ports/credential-provider.js";

export const keychainServiceName = "nexora";
export const keychainAccountName = "openai";
export const macOsSecurityPath = "/usr/bin/security";
export const keychainCommandTimeoutMs = 4_000;
const maximumCommandOutputBytes = 16_384;

export interface KeychainCommandResult {
  /** Exit code, or null when the helper could not run at all. */
  readonly code: number | null;
  readonly stdout: string;
}

export type KeychainCommandRunner = (args: readonly string[], signal: AbortSignal) => Promise<KeychainCommandResult>;

export interface KeychainCredentialSourceOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (filePath: string) => boolean;
  readonly runner?: KeychainCommandRunner;
  readonly service?: string;
  /** Fixed account override; by default the account is the provider name. */
  readonly account?: string;
}

/** `security find-generic-password -s <service> -a <account> -w` */
export function keychainLookupArgs(service = keychainServiceName, account = keychainAccountName): readonly string[] {
  return ["find-generic-password", "-s", service, "-a", account, "-w"];
}

function defaultRunner(signal: AbortSignal, args: readonly string[]): Promise<KeychainCommandResult> {
  return new Promise((resolve) => {
    execFile(macOsSecurityPath, [...args], {
      encoding: "utf8",
      maxBuffer: maximumCommandOutputBytes,
      timeout: keychainCommandTimeoutMs,
      killSignal: "SIGKILL",
      signal,
      windowsHide: true,
    }, (error, stdout) => {
      if (error !== null) {
        const code = typeof (error as { readonly code?: unknown }).code === "number"
          ? (error as { readonly code: number }).code
          : null;
        // stderr is deliberately discarded: it can contain the account or item.
        resolve({ code, stdout: "" });
        return;
      }
      resolve({ code: 0, stdout: typeof stdout === "string" ? stdout : "" });
    });
  });
}

/**
 * macOS Keychain source behind `security`.
 *
 * Opt-in through `NEXORA_KEYCHAIN=1`: reading a keychain item can prompt the OS,
 * so it is never attempted implicitly. `status()` only checks that the opt-in is
 * present, the platform is macOS and the helper exists; it never reads the item.
 * `resolve()` runs a fixed absolute binary with an argument array (no shell) and
 * a bounded output buffer, and maps exit codes to fixed credential errors.
 */
export class KeychainCredentialSource implements CredentialFallback {
  readonly backend: KeychainBackend;
  readonly #enabled: boolean;
  readonly #runner: KeychainCommandRunner;
  readonly #service: string;
  readonly #account: string | undefined;

  constructor(options: KeychainCredentialSourceOptions = {}) {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const exists = options.exists ?? existsSync;
    const runner = options.runner ?? ((args, signal) => defaultRunner(signal, args));
    this.#runner = runner;
    this.#service = options.service ?? keychainServiceName;
    this.#account = options.account;
    const optedIn = env.NEXORA_KEYCHAIN === "1";
    this.#enabled = optedIn && platform === "darwin" && exists(macOsSecurityPath);
    this.backend = this.#enabled ? "macos-security" : "unavailable";
  }

  status(ref: CredentialRef): { readonly status: "available" | "missing" | "unavailable" } {
    assertRef(ref);
    return { status: this.#enabled ? "available" : "unavailable" };
  }

  async resolve(ref: CredentialRef, signal: AbortSignal): Promise<string> {
    assertRef(ref);
    if (!this.#enabled) throw new CredentialProviderError("unavailable");
    if (signal.aborted) throw new CredentialProviderError("aborted");
    // One keychain item per provider, so switching providers cannot read the
    // wrong secret.
    const result = await this.#runner(keychainLookupArgs(this.#service, this.#account ?? ref), signal);
    if (signal.aborted) throw new CredentialProviderError("aborted");
    if (result.code === 0) {
      const value = stripSingleTrailingNewline(result.stdout);
      if (value.length === 0) throw new CredentialProviderError("missing");
      return value;
    }
    // errSecItemNotFound = 44, errSecAuthFailed = 51 on macOS.
    if (result.code === 44) throw new CredentialProviderError("missing");
    if (result.code === 51) throw new CredentialProviderError("denied");
    throw new CredentialProviderError("unavailable");
  }
}

function stripSingleTrailingNewline(value: string): string {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

function assertRef(ref: CredentialRef): void {
  if (!isCredentialRef(ref)) throw new CredentialProviderError("unavailable");
}
