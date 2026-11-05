import { getEventListeners } from "node:events";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SafeCredentialProvider, defaultCredentialTimeoutMs } from "../../../src/adapters/credentials/safe-credential-provider.js";
import { CredentialProviderError, type CredentialFallback, type CredentialProviderErrorCode, type CredentialRef } from "../../../src/ports/credential-provider.js";

const dummySecret = "sk-dummy-secret-never-live";
const signal = () => new AbortController().signal;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function failure(promise: Promise<unknown>, code: CredentialProviderErrorCode): Promise<CredentialProviderError> {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(CredentialProviderError);
  expect(error).toMatchObject({ name: "CredentialProviderError", code, message: `Credential resolution failed: ${code}` });
  expect(inspect(error)).not.toContain(dummySecret);
  expect(JSON.stringify(error)).not.toContain(dummySecret);
  expect(error).not.toHaveProperty("cause");
  return error as CredentialProviderError;
}

function deferred() {
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("SafeCredentialProvider", () => {
  it("resolves explicit injection before an environment candidate without exposing either in status", async () => {
    const provider = new SafeCredentialProvider({ env: { OPENAI_API_KEY: "sk-dummy-env" }, injected: dummySecret });
    expect(provider.status("openai")).toEqual({ source: "injected", status: "available", keychain: "unavailable" });
    expect(JSON.stringify(provider.status("openai"))).not.toContain(dummySecret);
    expect(inspect(provider)).not.toContain(dummySecret);
    expect(JSON.stringify(provider)).not.toContain(dummySecret);
    await expect(provider.resolve("openai", signal())).resolves.toBe(dummySecret);
  });

  it("reports callback configuration without invoking the callback or consulting keychain", async () => {
    const injected = vi.fn((_signal: AbortSignal) => dummySecret);
    const provider = new SafeCredentialProvider({ env: {}, injected });
    expect(provider.status("openai")).toEqual({ source: "injected", status: "available", keychain: "unavailable" });
    expect(injected).not.toHaveBeenCalled();
    const abortSignal = signal();
    await expect(provider.resolve("openai", abortSignal)).resolves.toBe(dummySecret);
    expect(injected).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    const sourceSignal = injected.mock.calls[0]?.[0] as AbortSignal | undefined;
    expect(sourceSignal).not.toBe(abortSignal);
    expect(sourceSignal?.aborted).toBe(false);
    expect(getEventListeners(abortSignal, "abort")).toHaveLength(0);
  });

  it("reports available as configured, not remotely verified or resolvable", async () => {
    const injected = vi.fn(() => { throw new CredentialProviderError("denied"); });
    const provider = new SafeCredentialProvider({ env: {}, injected });
    expect(provider.status("openai")).toEqual({ source: "injected", status: "available", keychain: "unavailable" });
    expect(injected).not.toHaveBeenCalled();
    await failure(provider.resolve("openai", signal()), "denied");
    expect(provider.status("openai")).toEqual({ source: "injected", status: "available", keychain: "unavailable" });
    expect(injected).toHaveBeenCalledOnce();
  });

  it("resolves environment values afresh without caching resolved secrets", async () => {
    const env = { OPENAI_API_KEY: "sk-dummy-env-1" };
    const provider = new SafeCredentialProvider({ env });
    expect(provider.status("openai")).toEqual({ source: "environment", status: "available", keychain: "unavailable" });
    await expect(provider.resolve("openai", signal())).resolves.toBe("sk-dummy-env-1");
    env.OPENAI_API_KEY = "sk-dummy-env-2";
    await expect(provider.resolve("openai", signal())).resolves.toBe("sk-dummy-env-2");
  });

  it("does not fall back from invalid injection to environment", async () => {
    const provider = new SafeCredentialProvider({ env: { OPENAI_API_KEY: dummySecret }, injected: "invalid\ncredential" });
    expect(provider.status("openai")).toEqual({ source: "injected", status: "invalid", keychain: "unavailable" });
    await failure(provider.resolve("openai", signal()), "invalid");
  });

  it.each(["", "invalid\ncredential"])("does not fall back after callback resolution reports a missing or invalid credential", async (candidate) => {
    const injected = vi.fn(() => candidate);
    const provider = new SafeCredentialProvider({ env: { OPENAI_API_KEY: dummySecret }, injected });
    expect(provider.status("openai")).toEqual({ source: "injected", status: "available", keychain: "unavailable" });
    expect(injected).not.toHaveBeenCalled();
    await failure(provider.resolve("openai", signal()), candidate === "" ? "missing" : "invalid");
    expect(injected).toHaveBeenCalledOnce();
  });

  it.each(["", "invalid\ncredential"])("syntax-checks environment candidates without returning credential content", async (candidate) => {
    const provider = new SafeCredentialProvider({ env: { OPENAI_API_KEY: candidate } });
    const expected = candidate === "" ? "missing" : "invalid";
    expect(provider.status("openai")).toEqual({ source: "environment", status: expected, keychain: "unavailable" });
    await failure(provider.resolve("openai", signal()), expected);
  });

  it("reports no candidate and a fixed missing error", async () => {
    const provider = new SafeCredentialProvider({ env: {} });
    expect(provider.status("openai")).toEqual({ source: "none", status: "missing", keychain: "unavailable" });
    await failure(provider.resolve("openai", signal()), "missing");
  });

  it.each(["", " ", "a\n", "a\r", "a\0", "a\t", "a\u007f", "a\u0085", "a".repeat(8_193)])("validates a configured string before returning it", async (injected) => {
    const provider = new SafeCredentialProvider({ env: {}, injected });
    const expected = injected === "" ? "missing" : "invalid";
    expect(provider.status("openai")).toEqual({ source: "injected", status: expected, keychain: "unavailable" });
    await failure(provider.resolve("openai", signal()), expected);
  });

  it("accepts the exact secret length boundary", async () => {
    const provider = new SafeCredentialProvider({ env: {}, injected: "a".repeat(8_192) });
    await expect(provider.resolve("openai", signal())).resolves.toHaveLength(8_192);
  });

  it.each([undefined, null, 42, {}, "a\n", "a".repeat(8_193)])("validates callback results as untrusted values", async (value) => {
    const injected = (() => value) as unknown as (signal: AbortSignal) => string;
    await failure(new SafeCredentialProvider({ env: {}, injected }).resolve("openai", signal()), value === undefined ? "missing" : "invalid");
  });

  it.each(["sync", "async"] as const)("replaces a %s raw candidate error without retaining a message, cause or secret", async (mode) => {
    const raw = new Error(`credential lookup contains ${dummySecret}`, { cause: dummySecret });
    const injected = () => { if (mode === "sync") throw raw; return Promise.reject(raw); };
    const error = await failure(new SafeCredentialProvider({ env: {}, injected }).resolve("openai", signal()), "candidate_failure");
    expect(error).not.toBe(raw);
    expect(Object.keys(error).sort()).toEqual(["code", "name"]);
  });

  it.each(["missing", "unavailable", "interaction_required", "denied", "timeout", "invalid", "candidate_failure", "aborted"] as const)("preserves only the fixed %s error code", async (code) => {
    const raw = new CredentialProviderError(code);
    const provider = new SafeCredentialProvider({ env: {}, injected: () => { throw raw; } });
    const error = await failure(provider.resolve("openai", signal()), code);
    expect(error).not.toBe(raw);
    expect(Object.isFrozen(error)).toBe(true);
  });

  it("does not allow a cast error code to become diagnostic text", () => {
    const error = new CredentialProviderError(dummySecret as CredentialProviderErrorCode);
    expect(error.code).toBe("candidate_failure");
    expect(inspect(error)).not.toContain(dummySecret);
  });

  it("rejects a malformed reference without executing candidates", async () => {
    const injected = vi.fn(() => dummySecret);
    const provider = new SafeCredentialProvider({ env: {}, injected });
    for (const ref of ["", "OpenAI", "bad/ref", "x".repeat(33)]) {
      await failure(provider.resolve(ref, signal()), "unavailable");
      expect(() => provider.status(ref)).toThrow("Credential resolution failed: unavailable");
    }
    expect(injected).not.toHaveBeenCalled();
  });

  it("reads one environment variable per provider", async () => {
    const provider = new SafeCredentialProvider({
      env: { OPENAI_API_KEY: "sk-openai-fixture", DEEPSEEK_API_KEY: "sk-deepseek-fixture" },
    });
    expect(await provider.resolve("deepseek", signal())).toBe("sk-deepseek-fixture");
    expect(provider.status("deepseek")).toMatchObject({ source: "environment", status: "available" });
    // A configured name wins over the derived default.
    const named = new SafeCredentialProvider({
      env: { GATEWAY_KEY: "sk-gateway-fixture" },
      envNames: { gateway: "GATEWAY_KEY" },
    });
    expect(await named.resolve("gateway", signal())).toBe("sk-gateway-fixture");
    expect(new SafeCredentialProvider({ env: {} }).status("deepseek").status).toBe("missing");
  });

  it("rejects a pre-aborted signal without resolving or leaking the abort reason", async () => {
    const injected = vi.fn(() => dummySecret);
    const controller = new AbortController();
    controller.abort(new Error(dummySecret));
    await failure(new SafeCredentialProvider({ env: {}, injected }).resolve("openai", controller.signal), "aborted");
    expect(injected).not.toHaveBeenCalled();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it.each(["resolve", "reject"] as const)("bounds a callback that ignores cancellation and handles late %s", async (settlement) => {
    vi.useFakeTimers();
    const candidate = deferred();
    const controller = new AbortController();
    let sourceSignal!: AbortSignal;
    const provider = new SafeCredentialProvider({ env: {}, injected: (signal) => { sourceSignal = signal; return candidate.promise; } });
    const rejected = failure(provider.resolve("openai", controller.signal), "timeout");
    expect(sourceSignal).not.toBe(controller.signal);
    expect(sourceSignal.aborted).toBe(false);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(defaultCredentialTimeoutMs);
    await rejected;
    expect(sourceSignal.aborted).toBe(true);
    expect(sourceSignal.reason).toMatchObject({ code: "timeout" });
    expect(controller.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    if (settlement === "resolve") candidate.resolve(dummySecret);
    else candidate.reject(new Error(dummySecret));
    await vi.advanceTimersByTimeAsync(0);
  });

  it.each(["resolve", "reject"] as const)("cleans cancellation resources and handles late %s without returning a credential", async (settlement) => {
    vi.useFakeTimers();
    const candidate = deferred();
    const controller = new AbortController();
    let sourceSignal!: AbortSignal;
    const provider = new SafeCredentialProvider({ env: {}, injected: (signal) => { sourceSignal = signal; return candidate.promise; } });
    const rejected = failure(provider.resolve("openai", controller.signal), "aborted");
    expect(sourceSignal).not.toBe(controller.signal);
    expect(sourceSignal.aborted).toBe(false);
    controller.abort(new Error(dummySecret));
    await rejected;
    expect(sourceSignal.aborted).toBe(true);
    expect(sourceSignal.reason).toMatchObject({ code: "aborted" });
    expect(inspect(sourceSignal.reason)).not.toContain(dummySecret);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    if (settlement === "resolve") candidate.resolve(dummySecret);
    else candidate.reject(new Error(dummySecret));
    await vi.advanceTimersByTimeAsync(0);
  });

  it.each(["resolve", "reject"] as const)("keeps a timeout fixed when the child abort listener immediately %ss the candidate", async (settlement) => {
    vi.useFakeTimers();
    let sourceSignal!: AbortSignal;
    const controller = new AbortController();
    const provider = new SafeCredentialProvider({ env: {}, timeoutMs: 20, injected: (signal) => {
      sourceSignal = signal;
      return new Promise<string>((resolve, reject) => {
        signal.addEventListener("abort", () => {
          if (settlement === "resolve") resolve(dummySecret);
          else reject(new Error(dummySecret));
        }, { once: true });
      });
    } });
    const rejected = failure(provider.resolve("openai", controller.signal), "timeout");
    await vi.advanceTimersByTimeAsync(20);
    await rejected;
    expect(sourceSignal.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(sourceSignal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets synchronous cancellation dominate a candidate exception", async () => {
    const controller = new AbortController();
    const provider = new SafeCredentialProvider({ env: {}, injected: () => { controller.abort(dummySecret); throw new Error(dummySecret); } });
    await failure(provider.resolve("openai", controller.signal), "aborted");
  });

  it("supports a shorter configured deadline and clears it after successful resolution", async () => {
    vi.useFakeTimers();
    const provider = new SafeCredentialProvider({ env: {}, injected: () => new Promise<string>(() => {}), timeoutMs: 20 });
    const rejected = failure(provider.resolve("openai", signal()), "timeout");
    await vi.advanceTimersByTimeAsync(20);
    await rejected;
    await new SafeCredentialProvider({ env: {}, injected: dummySecret, timeoutMs: 20 }).resolve("openai", signal());
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, NaN, Infinity, 0.5, 2_147_483_648])("rejects invalid deadlines with fixed text", (timeoutMs) => {
    expect(() => new SafeCredentialProvider({ env: {}, timeoutMs })).toThrow("Credential resolution failed: invalid");
  });
});

describe("SafeCredentialProvider keychain fallback", () => {
  function fallback(options: {
    readonly status?: "available" | "missing" | "unavailable";
    readonly backend?: "macos-security" | "unavailable";
    readonly resolve?: (signal: AbortSignal) => Promise<string>;
  } = {}) {
    let calls = 0;
    const provider: CredentialFallback = {
      backend: options.backend ?? "macos-security",
      status: (_ref: CredentialRef) => ({ status: options.status ?? "available" }),
      resolve: (_ref: CredentialRef, signal: AbortSignal) => {
        calls += 1;
        return options.resolve === undefined ? Promise.resolve(dummySecret) : options.resolve(signal);
      },
    };
    return { provider, calls: () => calls };
  }

  it("prefers explicit injection and the environment over the keychain", async () => {
    const injected = fallback({ resolve: () => Promise.resolve("sk-from-keychain") });
    const withInjection = new SafeCredentialProvider({ env: { OPENAI_API_KEY: "sk-env" }, injected: dummySecret, fallback: injected.provider });
    expect(withInjection.status("openai")).toMatchObject({ source: "injected", keychain: "macos-security" });
    await expect(withInjection.resolve("openai", signal())).resolves.toBe(dummySecret);
    expect(injected.calls()).toBe(0);

    const fromEnv = fallback({ resolve: () => Promise.resolve("sk-from-keychain") });
    const withEnv = new SafeCredentialProvider({ env: { OPENAI_API_KEY: "sk-env" }, fallback: fromEnv.provider });
    expect(withEnv.status("openai")).toMatchObject({ source: "environment", keychain: "macos-security" });
    await expect(withEnv.resolve("openai", signal())).resolves.toBe("sk-env");
    expect(fromEnv.calls()).toBe(0);
  });

  it("never falls back when an explicit environment value is broken", async () => {
    const keychain = fallback({ resolve: () => Promise.resolve("sk-from-keychain") });
    const provider = new SafeCredentialProvider({ env: { OPENAI_API_KEY: "" }, fallback: keychain.provider });
    expect(provider.status("openai")).toMatchObject({ source: "environment", status: "missing" });
    await failure(provider.resolve("openai", signal()), "missing");
    expect(keychain.calls()).toBe(0);
  });

  it("uses the keychain when nothing else is configured", async () => {
    const keychain = fallback();
    const provider = new SafeCredentialProvider({ env: {}, fallback: keychain.provider });
    expect(provider.status("openai")).toEqual({ source: "keychain", status: "available", keychain: "macos-security" });
    expect(JSON.stringify(provider.status("openai"))).not.toContain(dummySecret);
    await expect(provider.resolve("openai", signal())).resolves.toBe(dummySecret);
    expect(keychain.calls()).toBe(1);
  });

  it("reports a disabled or unrunnable keychain as unavailable", async () => {
    const keychain = fallback({
      status: "unavailable",
      backend: "unavailable",
      resolve: () => Promise.reject(new CredentialProviderError("unavailable")),
    });
    const provider = new SafeCredentialProvider({ env: {}, fallback: keychain.provider });
    expect(provider.status("openai")).toEqual({ source: "none", status: "missing", keychain: "unavailable" });
    await failure(provider.resolve("openai", signal()), "unavailable");
  });

  it("propagates fixed keychain failures and applies the deadline", async () => {
    const missing = fallback({ resolve: () => Promise.reject(new CredentialProviderError("missing")) });
    await failure(new SafeCredentialProvider({ env: {}, fallback: missing.provider }).resolve("openai", signal()), "missing");

    const hanging = fallback({ resolve: () => new Promise<string>(() => undefined) });
    await failure(new SafeCredentialProvider({ env: {}, fallback: hanging.provider, timeoutMs: 20 }).resolve("openai", signal()), "timeout");

    const controller = new AbortController();
    const aborting = fallback({ resolve: () => new Promise<string>(() => undefined) });
    const running = new SafeCredentialProvider({ env: {}, fallback: aborting.provider }).resolve("openai", controller.signal);
    controller.abort();
    await failure(running, "aborted");
  });
});
