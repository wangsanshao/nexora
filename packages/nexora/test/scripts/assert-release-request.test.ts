import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  RELEASE_REGISTRY_CHECK_FAILED,
  RELEASE_VERSION_ALREADY_PUBLISHED,
  assertVersionNotPublished,
  runReleaseRequestCheck,
  validateReleaseRequest,
  type ReleaseFetch,
  type ReleaseManifest,
} from "../../../../scripts/assert-release-request.mjs";

const realManifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as ReleaseManifest;

const scriptPath = fileURLToPath(new URL("../../../../scripts/assert-release-request.mjs", import.meta.url));
const validEnv = { INPUT_CONFIRM: "publish", INPUT_VERSION: realManifest.version };

function fetchStatus(status: number): ReleaseFetch {
  return async () => ({ status });
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error("expected the release check to reject");
}

describe("release request guard", () => {
  it("accepts a valid request only after confirming the version is unpublished", async () => {
    const calls: { url: string; headers: Record<string, string> | undefined }[] = [];
    const fetchImpl: ReleaseFetch = async (url, init) => {
      calls.push({ url, headers: init?.headers });
      return { status: 404 };
    };
    const logs: string[] = [];

    await expect(
      runReleaseRequestCheck({ env: validEnv, manifest: realManifest, fetchImpl, log: (message) => logs.push(message) }),
    ).resolves.toBe(realManifest);

    expect(calls).toEqual([
      {
        url: `https://registry.npmjs.org/@nexora-codeworks%2Fnexora-code/${encodeURIComponent(realManifest.version)}`,
        headers: { accept: "application/json" },
      },
    ]);
    expect(logs).toEqual([`Release request accepted: ${realManifest.name}@${realManifest.version}`]);
  });

  it("rejects an already-published version with a stable error code", async () => {
    const fetchImpl = vi.fn(fetchStatus(200));
    const error = await runReleaseRequestCheck({
      env: validEnv,
      manifest: realManifest,
      fetchImpl,
      log: () => {},
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.startsWith(`${RELEASE_VERSION_ALREADY_PUBLISHED}: `)).toBe(true);
    expect((error as Error).message).toContain(`${realManifest.name}@${realManifest.version}`);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fails loudly when the registry cannot be queried", async () => {
    const networkError = Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const failingFetch: ReleaseFetch = async () => {
      throw networkError;
    };
    const networkFailure = await captureError(
      assertVersionNotPublished({ name: realManifest.name, version: realManifest.version, fetchImpl: failingFetch }),
    );
    expect(networkFailure.message.startsWith(`${RELEASE_REGISTRY_CHECK_FAILED}: `)).toBe(true);
    expect(networkFailure.message).toContain("ENOTFOUND");

    const statusFailure = await captureError(
      assertVersionNotPublished({ name: realManifest.name, version: realManifest.version, fetchImpl: fetchStatus(503) }),
    );
    expect(statusFailure.message.startsWith(`${RELEASE_REGISTRY_CHECK_FAILED}: `)).toBe(true);
    expect(statusFailure.message).toContain("HTTP 503");
  });

  it("does not leak credentials or add an Authorization header", async () => {
    let seenHeaders: Record<string, string> | undefined;
    const fetchImpl: ReleaseFetch = async (_url, init) => {
      seenHeaders = init?.headers;
      throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } });
    };
    const error = await captureError(
      runReleaseRequestCheck({
        env: { ...validEnv, NPM_TOKEN: "do-not-leak-this-token", NODE_AUTH_TOKEN: "also-secret" },
        manifest: realManifest,
        fetchImpl,
        log: () => {},
      }),
    );

    expect(seenHeaders).toEqual({ accept: "application/json" });
    expect(error.message).toContain(RELEASE_REGISTRY_CHECK_FAILED);
    expect(error.message).not.toContain("do-not-leak-this-token");
    expect(error.message).not.toContain("also-secret");
  });

  it("validates inputs against packages/nexora/package.json before touching the registry", async () => {
    const fetchImpl = vi.fn(fetchStatus(404));

    expect(() => validateReleaseRequest({ env: { ...validEnv, INPUT_CONFIRM: "yes" }, manifest: realManifest })).toThrow(
      'confirm input must be exactly "publish"',
    );
    expect(() => validateReleaseRequest({ env: { ...validEnv, INPUT_VERSION: "v1.2.3" }, manifest: realManifest })).toThrow(
      "semver",
    );
    const placeholder = { ...realManifest, version: "0.0.0" };
    expect(() =>
      validateReleaseRequest({ env: { ...validEnv, INPUT_VERSION: "0.0.0" }, manifest: placeholder }),
    ).toThrow("placeholder 0.0.0");
    expect(() => validateReleaseRequest({ env: { ...validEnv, INPUT_VERSION: "9.9.9" }, manifest: realManifest })).toThrow(
      "does not match packages/nexora/package.json",
    );
    const badRepository = { ...realManifest, repository: { ...realManifest.repository, directory: "packages/other" } };
    expect(() => validateReleaseRequest({ env: validEnv, manifest: badRepository })).toThrow("repository");

    await expect(
      runReleaseRequestCheck({
        env: { ...validEnv, INPUT_VERSION: "9.9.9" },
        manifest: realManifest,
        fetchImpl,
        log: () => {},
      }),
    ).rejects.toThrow("does not match");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps the CLI exit path non-zero for invalid requests without printing secrets", () => {
    const result = spawnSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        INPUT_CONFIRM: "publish",
        INPUT_VERSION: "9.9.9",
        NPM_TOKEN: "do-not-leak-this-token",
      },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Release request rejected:");
    expect(result.stderr).toContain("does not match packages/nexora/package.json");
    expect(result.stderr).not.toContain("do-not-leak-this-token");
  });
});
