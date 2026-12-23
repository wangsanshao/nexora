/**
 * Runtime guard for a manually dispatched release workflow.
 *
 * Kept as a script rather than inline shell so the workflow inputs never get
 * interpolated into a command line. It also checks the npm registry up front so
 * a request for an already-published version fails before the expensive checks
 * and publish step run.
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const RELEASE_VERSION_ALREADY_PUBLISHED = "release_version_already_published";
export const RELEASE_REGISTRY_CHECK_FAILED = "release_registry_check_failed";

const semverPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const registryBaseUrl = "https://registry.npmjs.org";

export function loadPackageManifest() {
  return JSON.parse(readFileSync(new URL("../packages/nexora/package.json", import.meta.url), "utf8"));
}

/**
 * Validate the manual request against the package manifest. This stays local
 * and runs before any registry request so malformed requests never touch the
 * network.
 */
export function validateReleaseRequest({ env = process.env, manifest = loadPackageManifest() } = {}) {
  if (env.INPUT_CONFIRM !== "publish") throw new Error('confirm input must be exactly "publish"');

  const requested = env.INPUT_VERSION;
  if (typeof requested !== "string" || !semverPattern.test(requested)) {
    throw new Error("version input must be a semver string");
  }
  if (requested === "0.0.0") throw new Error("version must not be the placeholder 0.0.0");

  if (manifest.version !== requested) {
    throw new Error(`requested version ${requested} does not match packages/nexora/package.json (${manifest.version})`);
  }

  const repository = manifest.repository;
  const expected = "git+https://github.com/wangsanshao/nexora.git";
  if (repository?.url !== expected || repository?.directory !== "packages/nexora") {
    throw new Error("package repository must point at this repository and directory");
  }

  return manifest;
}

function registryVersionUrl(name, version) {
  const packagePath = name.startsWith("@") ? name.replace("/", "%2F") : encodeURIComponent(name);
  return `${registryBaseUrl}/${packagePath}/${encodeURIComponent(version)}`;
}

function describeFetchError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const causeCode = error && typeof error === "object" ? error.cause?.code : undefined;
  return typeof causeCode === "string" && causeCode.length > 0 ? `${causeCode} (${message})` : message;
}

/**
 * Reject a version that already exists in the registry, and fail loudly when
 * the registry cannot answer. Only the public package name/version and HTTP
 * status are reported; no request credentials are sent or logged.
 */
export async function assertVersionNotPublished({ name, version, fetchImpl = fetch }) {
  const url = registryVersionUrl(name, version);
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new Error(`${RELEASE_REGISTRY_CHECK_FAILED}: unable to query ${url}: ${describeFetchError(error)}`);
  }

  if (response.status === 404) return;
  if (response.status === 200) {
    throw new Error(
      `${RELEASE_VERSION_ALREADY_PUBLISHED}: ${name}@${version} is already published on the npm registry; choose a new version before releasing`,
    );
  }
  throw new Error(
    `${RELEASE_REGISTRY_CHECK_FAILED}: unexpected registry response HTTP ${response.status} while checking ${name}@${version}`,
  );
}

export async function runReleaseRequestCheck({
  env = process.env,
  manifest = loadPackageManifest(),
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  validateReleaseRequest({ env, manifest });
  await assertVersionNotPublished({ name: manifest.name, version: manifest.version, fetchImpl });
  log(`Release request accepted: ${manifest.name}@${manifest.version}`);
  return manifest;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    await runReleaseRequestCheck();
  } catch (error) {
    console.error(`Release request rejected: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
