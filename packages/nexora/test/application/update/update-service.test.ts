import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { RegistryFetch, RegistryFetchInit, RegistryFetchResponse } from "../../../src/adapters/update/npm-registry-client.js";
import { NPM_REGISTRY_DOCUMENT_URL } from "../../../src/adapters/update/npm-registry-client.js";
import type { UpdateInstallRequest, UpdateInstallOutcome } from "../../../src/adapters/update/npm-install-runner.js";
import {
  checkForUpdate,
  compareSemver,
  isNewerVersion,
  runUpdate,
  UPDATE_CHECK_CACHE_FILE,
  UPDATE_CHECK_CACHE_TTL_MS,
} from "../../../src/application/update/update-service.js";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-update-"));
  roots.push(root);
  return root;
}

function response(status: number, body: unknown): RegistryFetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function fetchCalls(): { calls: { url: string; init: RegistryFetchInit }[]; fetchImpl: RegistryFetch } {
  const calls: { url: string; init: RegistryFetchInit }[] = [];
  const fetchImpl: RegistryFetch = async (url, init) => {
    calls.push({ url, init });
    return response(200, {
      "dist-tags": { latest: "1.0.0", beta: "0.0.1-beta.10" },
      versions: {
        "1.0.0": { name: "@nexora-codeworks/nexora-code" },
        "0.0.1-beta.10": { name: "@nexora-codeworks/nexora-code" },
        "0.0.1-beta.2": { name: "@nexora-codeworks/nexora-code" },
      },
    });
  };
  return { calls, fetchImpl };
}

function forbidFetch(): RegistryFetch {
  return async () => {
    throw new Error("fetch must not be called");
  };
}

describe("semver comparison", () => {
  it("orders major, minor, patch", () => {
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.0.1", "1.0.0")).toBe(1);
    expect(compareSemver("1.0.0", "1.0.1")).toBe(-1);
    expect(compareSemver("1.1.0", "1.0.9")).toBe(1);
    expect(compareSemver("2.0.0", "1.99.99")).toBe(1);
  });

  it("orders prerelease identifiers numerically and below the release", () => {
    expect(compareSemver("0.0.1-beta.2", "0.0.1-beta.10")).toBe(-1);
    expect(compareSemver("0.0.1-beta.10", "0.0.1-beta.2")).toBe(1);
    expect(compareSemver("0.0.1-beta.2", "0.0.1-beta.2")).toBe(0);
    expect(compareSemver("0.0.1-beta.0", "0.0.1")).toBe(-1);
    expect(compareSemver("0.0.1", "0.0.1-beta.99")).toBe(1);
    expect(compareSemver("0.0.1-alpha.1", "0.0.1-beta.1")).toBe(-1);
    expect(compareSemver("0.0.1-beta.1", "0.0.1-beta")).toBe(1);
    expect(compareSemver("0.0.1-beta.1", "0.0.1-beta.1.1")).toBe(-1);
    expect(compareSemver("0.0.1-1", "0.0.1-alpha")).toBe(-1);
  });

  it("ignores build metadata and accepts a v prefix", () => {
    expect(compareSemver("1.2.3+build.1", "1.2.3+build.2")).toBe(0);
    expect(compareSemver("1.2.3-rc.1+sha.abc", "1.2.3-rc.1+sha.def")).toBe(0);
    expect(compareSemver("v1.2.3", "1.2.3")).toBe(0);
    expect(isNewerVersion("0.0.1-beta.10", "0.0.1-beta.2")).toBe(true);
    expect(isNewerVersion("0.0.1-beta.2", "0.0.1-beta.2")).toBe(false);
    expect(isNewerVersion("0.0.1-beta.1", "0.0.1-beta.2")).toBe(false);
  });

  it("rejects malformed versions", () => {
    for (const version of ["", "1", "1.2", "1.2.3.4", "01.2.3", "1.2.3-", "1.2.3-01", "1.2.3+meta..x", "not-a-version"]) {
      expect(() => compareSemver(version, "1.0.0")).toThrow(TypeError);
    }
  });
});

describe("checkForUpdate", () => {
  it("checks the encoded registry URL with GET only and no credentials", async () => {
    const { calls, fetchImpl } = fetchCalls();
    const result = await checkForUpdate({
      currentVersion: "0.0.1-beta.2",
      env: {},
      fetchImpl,
      now: () => NOW,
    });
    expect(result).toEqual({
      status: "available",
      currentVersion: "0.0.1-beta.2",
      latestVersion: "0.0.1-beta.10",
      tag: "beta",
      installCommand: "npm install -g @nexora-codeworks/nexora-code@beta",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(NPM_REGISTRY_DOCUMENT_URL);
    expect(calls[0]!.url).toBe("https://registry.npmjs.org/@nexora-codeworks%2Fnexora-code");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.credentials).toBe("omit");
    expect(calls[0]!.init.headers).toEqual({ accept: "application/json" });
  });

  it("uses the beta dist-tag for prerelease current versions", async () => {
    const fetchImpl: RegistryFetch = async () => response(200, {
      "dist-tags": { latest: "0.1.0", beta: "0.0.1-beta.10" },
      versions: { "0.1.0": {}, "0.0.1-beta.10": {} },
    });
    const result = await checkForUpdate({ currentVersion: "0.0.1-beta.2", env: {}, fetchImpl });
    expect(result).toMatchObject({ status: "available", latestVersion: "0.0.1-beta.10", tag: "beta" });
  });

  it("falls back to latest when beta is absent for a prerelease", async () => {
    const fetchImpl: RegistryFetch = async () => response(200, {
      "dist-tags": { latest: "0.1.0" },
      versions: { "0.1.0": {} },
    });
    const result = await checkForUpdate({ currentVersion: "0.0.1-beta.2", env: {}, fetchImpl });
    expect(result).toEqual({
      status: "available",
      currentVersion: "0.0.1-beta.2",
      latestVersion: "0.1.0",
      tag: "latest",
      installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
    });
  });

  it("uses latest for stable versions and ignores the beta tag", async () => {
    const fetchImpl: RegistryFetch = async () => response(200, {
      "dist-tags": { latest: "1.0.1", beta: "2.0.0-beta.1" },
      versions: { "1.0.1": {}, "2.0.0-beta.1": {} },
    });
    const result = await checkForUpdate({ currentVersion: "1.0.0", env: {}, fetchImpl });
    expect(result).toEqual({
      status: "available",
      currentVersion: "1.0.0",
      latestVersion: "1.0.1",
      tag: "latest",
      installCommand: "npm install -g @nexora-codeworks/nexora-code@latest",
    });
  });

  it("reports up-to-date for same and older remote versions", async () => {
    for (const remote of ["0.0.1-beta.2", "0.0.1-beta.1", "0.0.1-beta.2"]) {
      const fetchImpl: RegistryFetch = async () => response(200, {
        "dist-tags": { beta: remote },
        versions: { [remote]: {} },
      });
      const result = await checkForUpdate({ currentVersion: "0.0.1-beta.2", env: {}, fetchImpl });
      expect(result).toEqual({ status: "up-to-date", currentVersion: "0.0.1-beta.2", latestVersion: remote });
    }
    const sameStable: RegistryFetch = async () => response(200, {
      "dist-tags": { latest: "1.0.0" },
      versions: { "1.0.0": {} },
    });
    expect(await checkForUpdate({ currentVersion: "1.0.0", env: {}, fetchImpl: sameStable }))
      .toEqual({ status: "up-to-date", currentVersion: "1.0.0", latestVersion: "1.0.0" });
    const betaOnly: RegistryFetch = async () => response(200, {
      "dist-tags": { beta: "2.0.0-beta.1" },
      versions: { "2.0.0-beta.1": {} },
    });
    expect(await checkForUpdate({ currentVersion: "1.0.0", env: {}, fetchImpl: betaOnly }))
      .toEqual({ status: "error", currentVersion: "1.0.0", reason: "missing_dist_tags" });
  });

  it("returns disabled without network for env flags and enabled=false", async () => {
    for (const options of [
      { env: { NEXORA_DISABLE_UPDATE_CHECK: "1" } },
      { env: { NO_UPDATE_NOTIFIER: "1" } },
      { env: {}, enabled: false },
    ]) {
      const result = await checkForUpdate({ currentVersion: "0.0.1-beta.2", fetchImpl: forbidFetch(), ...options });
      expect(result).toEqual({ status: "disabled" });
    }
    // A non-"1" value does not disable.
    const { calls, fetchImpl } = fetchCalls();
    const result = await checkForUpdate({
      currentVersion: "0.0.1-beta.2",
      env: { NEXORA_DISABLE_UPDATE_CHECK: "0" },
      fetchImpl,
    });
    expect(result.status).toBe("available");
    expect(calls).toHaveLength(1);
  });

  it("returns structured errors without throwing for bad current versions and registry failures", async () => {
    expect(await checkForUpdate({ currentVersion: "not-semver", env: {}, fetchImpl: forbidFetch() }))
      .toEqual({ status: "error", currentVersion: "not-semver", reason: "invalid_current_version" });

    const network: RegistryFetch = async () => {
      throw new Error("offline");
    };
    expect(await checkForUpdate({ currentVersion: "0.0.1-beta.2", env: {}, fetchImpl: network }))
      .toEqual({ status: "error", currentVersion: "0.0.1-beta.2", reason: "network_error" });

    const notFound: RegistryFetch = async () => response(404, { error: "Not found" });
    expect(await checkForUpdate({ currentVersion: "0.0.1-beta.2", env: {}, fetchImpl: notFound }))
      .toEqual({ status: "error", currentVersion: "0.0.1-beta.2", reason: "http_404" });

    const badJson: RegistryFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("bad json");
      },
    });
    expect(await checkForUpdate({ currentVersion: "0.0.1-beta.2", env: {}, fetchImpl: badJson }))
      .toEqual({ status: "error", currentVersion: "0.0.1-beta.2", reason: "invalid_response" });

    for (const body of [
      null,
      [],
      {},
      { "dist-tags": {}, versions: {} },
      { "dist-tags": { latest: 123 }, versions: {} },
      { "dist-tags": { latest: "1.0.0" }, versions: [] },
      { "dist-tags": { latest: "1.0.0" }, versions: {} },
      { "dist-tags": { latest: "1.0.0" }, versions: { "0.9.0": {} } },
      { "dist-tags": { latest: "nope" }, versions: { nope: {} } },
      { "dist-tags": { latest: undefined }, versions: {} },
    ]) {
      const fetchImpl: RegistryFetch = async () => response(200, body);
      const result = await checkForUpdate({ currentVersion: "0.0.1-beta.2", env: {}, fetchImpl });
      expect(result.status).toBe("error");
      if (result.status === "error") expect(result.reason.length).toBeGreaterThan(0);
    }
  });

  it("times out a hung registry request", async () => {
    const hanging: RegistryFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
    const started = Date.now();
    const result = await checkForUpdate({ currentVersion: "0.0.1-beta.2", env: {}, timeoutMs: 30, fetchImpl: hanging });
    expect(result).toEqual({ status: "error", currentVersion: "0.0.1-beta.2", reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("update-check cache", () => {
  it("writes 0600 metadata and serves cache hits without network", async () => {
    const stateDir = tempDir();
    const { calls, fetchImpl } = fetchCalls();
    const first = await checkForUpdate({ currentVersion: "0.0.1-beta.2", stateDir, env: {}, fetchImpl, now: () => NOW });
    expect(first.status).toBe("available");
    const cachePath = path.join(stateDir, UPDATE_CHECK_CACHE_FILE);
    expect(existsSync(cachePath)).toBe(true);
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toEqual({
      version: 1,
      checkedAt: NOW,
      latestVersion: "0.0.1-beta.10",
      tag: "beta",
    });
    if (process.platform !== "win32") {
      expect(statSync(cachePath).mode & 0o777).toBe(0o600);
    }

    const second = await checkForUpdate({
      currentVersion: "0.0.1-beta.2",
      stateDir,
      env: {},
      fetchImpl: forbidFetch(),
      now: () => NOW + 60_000,
    });
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);

    const current = await checkForUpdate({
      currentVersion: "0.0.1-beta.10",
      stateDir,
      env: {},
      fetchImpl: forbidFetch(),
      now: () => NOW + 60_000,
    });
    expect(current).toEqual({ status: "up-to-date", currentVersion: "0.0.1-beta.10", latestVersion: "0.0.1-beta.10" });
  });

  it("expires after the 24h TTL and force bypasses a fresh cache", async () => {
    const stateDir = tempDir();
    const first = fetchCalls();
    await checkForUpdate({ currentVersion: "0.0.1-beta.2", stateDir, env: {}, fetchImpl: first.fetchImpl, now: () => NOW });
    expect(first.calls).toHaveLength(1);

    const expired = fetchCalls();
    await checkForUpdate({
      currentVersion: "0.0.1-beta.2",
      stateDir,
      env: {},
      fetchImpl: expired.fetchImpl,
      now: () => NOW + UPDATE_CHECK_CACHE_TTL_MS,
    });
    expect(expired.calls).toHaveLength(1);

    const forced = fetchCalls();
    await checkForUpdate({
      currentVersion: "0.0.1-beta.2",
      stateDir,
      env: {},
      force: true,
      fetchImpl: forced.fetchImpl,
      now: () => NOW + 1,
    });
    expect(forced.calls).toHaveLength(1);
  });

  it("ignores corrupt, mismatched and future-dated caches", async () => {
    for (const content of [
      "{not json",
      JSON.stringify({ version: 2, checkedAt: NOW, latestVersion: "0.0.1-beta.10", tag: "beta" }),
      JSON.stringify({ version: 1, checkedAt: NOW, latestVersion: "not-semver", tag: "beta" }),
      JSON.stringify({ version: 1, checkedAt: NOW, latestVersion: "0.0.1-beta.10", tag: "next" }),
      JSON.stringify({ version: 1, checkedAt: "yesterday", latestVersion: "0.0.1-beta.10", tag: "beta" }),
      JSON.stringify({ version: 1, checkedAt: NOW + 1_000, latestVersion: "0.0.1-beta.10", tag: "beta" }),
    ]) {
      const stateDir = tempDir();
      writeFileSync(path.join(stateDir, UPDATE_CHECK_CACHE_FILE), content);
      const { calls, fetchImpl } = fetchCalls();
      const result = await checkForUpdate({ currentVersion: "0.0.1-beta.2", stateDir, env: {}, fetchImpl, now: () => NOW });
      expect(result.status).toBe("available");
      expect(calls).toHaveLength(1);
    }
  });

  it("degrades silently when the cache directory cannot be written", async () => {
    const root = tempDir();
    const stateDir = path.join(root, "not-a-directory");
    writeFileSync(stateDir, "file");
    const { fetchImpl } = fetchCalls();
    const result = await checkForUpdate({ currentVersion: "0.0.1-beta.2", stateDir, env: {}, fetchImpl, now: () => NOW });
    expect(result).toMatchObject({ status: "available", latestVersion: "0.0.1-beta.10" });
  });
});

describe("runUpdate", () => {
  function fakeRunner(outcome: UpdateInstallOutcome): { requests: UpdateInstallRequest[]; run: (request: UpdateInstallRequest) => Promise<UpdateInstallOutcome> } {
    const requests: UpdateInstallRequest[] = [];
    return {
      requests,
      run: async (request) => {
        requests.push(request);
        return outcome;
      },
    };
  }

  it("installs the selected tag through the injected runner", async () => {
    const stateDir = tempDir();
    const { fetchImpl } = fetchCalls();
    const { requests, run } = fakeRunner({ exitCode: 0, stdout: "added 1 package in 1s", stderr: "", timedOut: false });
    const result = await runUpdate({
      currentVersion: "0.0.1-beta.2",
      stateDir,
      env: {},
      fetchImpl,
      now: () => NOW,
      run,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      command: "npm",
      args: ["install", "-g", "@nexora-codeworks/nexora-code@beta"],
    });
    expect(result).toEqual({
      status: "updated",
      currentVersion: "0.0.1-beta.2",
      latestVersion: "0.0.1-beta.10",
      tag: "beta",
      installCommand: "npm install -g @nexora-codeworks/nexora-code@beta",
      exitCode: 0,
      output: "added 1 package in 1s",
    });
  });

  it("returns up-to-date without invoking the installer", async () => {
    const sameLatest: RegistryFetch = async () => response(200, {
      "dist-tags": { latest: "1.0.0" },
      versions: { "1.0.0": {} },
    });
    const { requests, run } = fakeRunner({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
    const result = await runUpdate({ currentVersion: "1.0.0", env: {}, fetchImpl: sameLatest, run });
    expect(result).toEqual({ status: "up-to-date", currentVersion: "1.0.0", latestVersion: "1.0.0" });
    expect(requests).toHaveLength(0);
  });

  it("reports install failures, timeouts, spawn errors and disabled state", async () => {
    const { fetchImpl } = fetchCalls();
    const base = { currentVersion: "0.0.1-beta.2", env: {}, fetchImpl, now: () => NOW };

    const failed = fakeRunner({ exitCode: 1, stdout: "", stderr: "npm ERR! code EACCES", timedOut: false });
    expect(await runUpdate({ ...base, run: failed.run })).toEqual({
      status: "error",
      currentVersion: "0.0.1-beta.2",
      reason: "install_failed",
      exitCode: 1,
      output: "npm ERR! code EACCES",
    });

    const timedOut = fakeRunner({ exitCode: null, stdout: "partial", stderr: "", timedOut: true });
    expect(await runUpdate({ ...base, run: timedOut.run })).toEqual({
      status: "error",
      currentVersion: "0.0.1-beta.2",
      reason: "timeout",
      output: "partial",
    });

    const spawnFailed = fakeRunner({ exitCode: null, stdout: "", stderr: "", timedOut: false, spawnError: "ENOENT" });
    expect(await runUpdate({ ...base, run: spawnFailed.run })).toEqual({
      status: "error",
      currentVersion: "0.0.1-beta.2",
      reason: "spawn_error",
    });

    const disabled = fakeRunner({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
    expect(await runUpdate({ ...base, env: { NO_UPDATE_NOTIFIER: "1" }, run: disabled.run })).toEqual({
      status: "error",
      currentVersion: "0.0.1-beta.2",
      reason: "disabled",
    });
    expect(disabled.requests).toHaveLength(0);

    const networkDown: RegistryFetch = async () => {
      throw new Error("offline");
    };
    expect(await runUpdate({ ...base, fetchImpl: networkDown, run: disabled.run })).toEqual({
      status: "error",
      currentVersion: "0.0.1-beta.2",
      reason: "network_error",
    });
  });

  it("converts a throwing runner into an error result", async () => {
    const { fetchImpl } = fetchCalls();
    const result = await runUpdate({
      currentVersion: "0.0.1-beta.2",
      env: {},
      fetchImpl,
      run: async () => {
        throw new Error("boom");
      },
    });
    expect(result).toEqual({ status: "error", currentVersion: "0.0.1-beta.2", reason: "install_failed" });
  });
});
