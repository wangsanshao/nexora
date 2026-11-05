import { describe, expect, it } from "vitest";

import {
  KeychainCredentialSource,
  keychainAccountName,
  keychainLookupArgs,
  keychainServiceName,
  macOsSecurityPath,
  type KeychainCommandResult,
} from "../../../src/adapters/credentials/keychain-credential-source.js";
import { CredentialProviderError } from "../../../src/ports/credential-provider.js";

const signal = () => new AbortController().signal;

interface Harness {
  readonly source: KeychainCredentialSource;
  readonly calls: Array<readonly string[]>;
  readonly signals: AbortSignal[];
}

function harness(options: {
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly exists?: boolean;
  readonly result?: KeychainCommandResult;
} = {}): Harness {
  const calls: Array<readonly string[]> = [];
  const signals: AbortSignal[] = [];
  const source = new KeychainCredentialSource({
    env: options.env ?? { NEXORA_KEYCHAIN: "1" },
    platform: options.platform ?? "darwin",
    exists: () => options.exists ?? true,
    runner: async (args, abort) => {
      calls.push(args);
      signals.push(abort);
      return options.result ?? { code: 0, stdout: "sk-keychain-fixture\n" };
    },
  });
  return { source, calls, signals };
}

async function failure(promise: Promise<unknown>, code: string): Promise<void> {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(CredentialProviderError);
  expect((error as CredentialProviderError).code).toBe(code);
  expect(JSON.stringify(error)).not.toContain("sk-keychain-fixture");
}

describe("macOS keychain credential source", () => {
  it("stays unavailable without the explicit opt-in", async () => {
    const env = harness({ env: {} });
    expect(env.source.backend).toBe("unavailable");
    expect(env.source.status("openai")).toEqual({ status: "unavailable" });
    await failure(env.source.resolve("openai", signal()), "unavailable");
    expect(env.calls).toEqual([]);
  });

  it("stays unavailable on other platforms and when the helper is missing", () => {
    expect(harness({ platform: "linux" }).source.backend).toBe("unavailable");
    expect(harness({ platform: "win32" }).source.backend).toBe("unavailable");
    expect(harness({ exists: false }).source.backend).toBe("unavailable");
  });

  it("reports availability from configuration only and never runs the helper", () => {
    const env = harness();
    expect(env.source.backend).toBe("macos-security");
    expect(env.source.status("openai")).toEqual({ status: "available" });
    expect(env.calls).toEqual([]);
  });

  it("runs the fixed helper with an argument array and returns the secret without the trailing newline", async () => {
    const env = harness({ result: { code: 0, stdout: "sk-keychain-fixture\r\n" } });
    await expect(env.source.resolve("openai", signal())).resolves.toBe("sk-keychain-fixture");
    expect(env.calls).toEqual([["find-generic-password", "-s", keychainServiceName, "-a", keychainAccountName, "-w"]]);
    expect(macOsSecurityPath).toBe("/usr/bin/security");
    expect(keychainLookupArgs()).toEqual(["find-generic-password", "-s", "nexora", "-a", "openai", "-w"]);
  });

  it("maps helper outcomes to fixed credential errors", async () => {
    await failure(harness({ result: { code: 44, stdout: "" } }).source.resolve("openai", signal()), "missing");
    await failure(harness({ result: { code: 51, stdout: "" } }).source.resolve("openai", signal()), "denied");
    await failure(harness({ result: { code: 1, stdout: "" } }).source.resolve("openai", signal()), "unavailable");
    await failure(harness({ result: { code: null, stdout: "" } }).source.resolve("openai", signal()), "unavailable");
    await failure(harness({ result: { code: 0, stdout: "\n" } }).source.resolve("openai", signal()), "missing");
  });

  it("does not call the helper for a pre-aborted signal and reports aborts that arrive during the call", async () => {
    const pre = harness();
    const controller = new AbortController();
    controller.abort();
    await failure(pre.source.resolve("openai", controller.signal), "aborted");
    expect(pre.calls).toEqual([]);

    const during = new AbortController();
    const source = new KeychainCredentialSource({
      env: { NEXORA_KEYCHAIN: "1" },
      platform: "darwin",
      exists: () => true,
      runner: async () => {
        during.abort();
        return { code: 0, stdout: "sk-keychain-fixture\n" };
      },
    });
    await failure(source.resolve("openai", during.signal), "aborted");
  });

  it("rejects a malformed reference before touching the keychain", async () => {
    const env = harness();
    for (const ref of ["", "OpenAI", "bad/ref", "x".repeat(33)]) {
      await failure(env.source.resolve(ref, signal()), "unavailable");
    }
    expect(env.calls).toEqual([]);
  });

  it("looks up one keychain item per provider", async () => {
    const env = harness();
    await env.source.resolve("deepseek", signal());
    expect(env.calls[0]).toEqual([
      "find-generic-password", "-s", "nexora", "-a", "deepseek", "-w",
    ]);
  });
});
