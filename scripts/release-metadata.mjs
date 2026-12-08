/**
 * Release metadata gate for the published package.
 *
 * `verify-pack.mjs` calls these assertions before and after `npm pack`, so a
 * missing repository field, a dropped provenance flag or an unexpected tarball
 * entry fails the same command that already proves offline installation.
 *
 * The default mode accepts the placeholder `0.0.0`; `--release` additionally
 * requires a real version, a license and a package README, which is the part a
 * human still has to decide before the first publish.
 */

const packageName = "@nexora-codeworks/nexora-code";
const repositoryHost = "github.com";
const repositoryPath = "wangsanshao/nexora";
const repositoryUrl = `git+https://${repositoryHost}/${repositoryPath}.git`;
const minimumNode = ">=22.13.1";
const publicExports = ["./app-server/experimental", "./jsonl/v1"];
const semverPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const spdxPattern = /^[A-Za-z0-9.+-]+$/;

function fail(message) {
  throw new Error(`Release metadata: ${message}`);
}

/**
 * The exact runtime dependency set (ADR-0026, ADR-0045). `package.json`, the
 * pack gate and this constant must agree; keeping the list here means the test
 * suite cannot drift from the gate.
 */
export const runtimeDependencies = Object.freeze({
  "@anthropic-ai/sdk": "1.5.0",
  "@modelcontextprotocol/sdk": "1.32.2",
  ajv: "8.20.0",
  execa: "10.0.1",
  openai: "7.51.0",
});

/**
 * Licenses a runtime dependency may carry. The set comes from the production
 * tree after the provider SDKs were added (ADR-0045): `Unlicense` is a
 * transitive dependency of `standardwebhooks`, which `@anthropic-ai/sdk` needs.
 * Extending this list is an ADR change, not a routine edit.
 */
export const allowedDependencyLicenses = Object.freeze([
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "MIT",
  "Unlicense",
]);

/**
 * Every installed package, direct or transitive, must carry an allowlisted
 * license. The scan sees the tree npm actually installed, so a dependency that
 * changes its license in a patch release is caught at release time.
 */
export function assertDependencyLicenses(packages, allowed = allowedDependencyLicenses) {
  const permitted = new Set(allowed);
  for (const entry of packages) {
    const declared = entry.license;
    const license = typeof declared === "string" ? declared : declared?.type;
    if (typeof license !== "string" || !permitted.has(license)) {
      fail(`dependency ${entry.name}@${entry.version} has a non-allowlisted license: ${String(license)}`);
    }
  }
  return packages.length;
}

/** npm purl for a scoped package: `pkg:npm/%40scope/name@version`. */
export function packagePurl(pkg) {
  const [scope, name] = String(pkg.name).split("/");
  if (!scope || !name) fail(`unscoped package name is not supported: ${pkg.name}`);
  return `pkg:npm/${encodeURIComponent(scope)}/${name}@${pkg.version}`;
}

/** purl for a dependency, scoped or unscoped. */
export function dependencyPurl(name, version) {
  const [scope, bare] = String(name).split("/");
  return bare === undefined
    ? `pkg:npm/${scope}@${version}`
    : `pkg:npm/${encodeURIComponent(scope)}/${bare}@${version}`;
}

export function assertPackageMetadata(pkg, options = {}) {
  const release = options.release === true;
  const readmePresent = options.readmePresent === true;

  if (pkg.name !== packageName) fail(`name must be ${packageName}`);
  if (typeof pkg.version !== "string" || !semverPattern.test(pkg.version)) fail("version must be semver");
  if (typeof pkg.description !== "string" || pkg.description.trim().length === 0) fail("description is required");

  const repository = pkg.repository;
  if (repository === null || typeof repository !== "object") fail("repository is required");
  if (repository.type !== "git") fail('repository.type must be "git"');
  if (repository.url !== repositoryUrl) fail(`repository.url must be ${repositoryUrl}`);
  if (repository.directory !== "packages/nexora") fail("repository.directory must be packages/nexora");

  const expectedHomepage = `https://${repositoryHost}/${repositoryPath}#readme`;
  if (pkg.homepage !== expectedHomepage) fail(`homepage must be ${expectedHomepage}`);
  if (pkg.bugs === null || typeof pkg.bugs !== "object" || pkg.bugs.url !== `https://${repositoryHost}/${repositoryPath}/issues`) {
    fail("bugs.url must point at the repository issues");
  }

  if (!Array.isArray(pkg.keywords) || pkg.keywords.length < 3) fail("keywords must list at least three values");
  for (const keyword of pkg.keywords) {
    if (typeof keyword !== "string" || keyword.length === 0 || keyword !== keyword.toLowerCase()) {
      fail("keywords must be non-empty lowercase strings");
    }
  }

  if (pkg.engines?.node !== minimumNode) fail(`engines.node must be ${minimumNode}`);
  if (pkg.publishConfig?.access !== "public") fail('publishConfig.access must be "public"');
  if (pkg.publishConfig?.provenance !== true) fail("publishConfig.provenance must be true");

  if (!Array.isArray(pkg.files) || pkg.files.length !== 1 || pkg.files[0] !== "dist") fail('files must be exactly ["dist"]');
  if (pkg.bin?.nexora !== "./dist/bin/nexora.js") fail("bin.nexora must point at dist/bin/nexora.js");

  const exports = Object.keys(pkg.exports ?? {}).sort();
  if (JSON.stringify(exports) !== JSON.stringify([...publicExports].sort())) {
    fail(`exports must be exactly ${publicExports.join(", ")}`);
  }
  const allowedDependencies = options.allowedDependencies ?? {};
  const dependencies = Object.entries(pkg.dependencies ?? {});
  if (dependencies.length !== Object.keys(allowedDependencies).length) {
    fail(`dependencies must be exactly ${JSON.stringify(allowedDependencies)}`);
  }
  for (const [name, version] of dependencies) {
    if (allowedDependencies[name] !== version) fail(`dependency ${name}@${version} is not allowlisted`);
  }
  for (const section of ["optionalDependencies", "peerDependencies"]) {
    if (Object.keys(pkg[section] ?? {}).length !== 0) fail(`${section} must remain empty`);
  }

  if (release) {
    if (pkg.version === "0.0.0") fail("release mode requires a real version, not 0.0.0");
    if (typeof pkg.license !== "string" || !spdxPattern.test(pkg.license)) fail("release mode requires an SPDX license identifier");
    if (!readmePresent) fail("release mode requires a package README.md");
  }
  return pkg;
}

export function assertTarballFiles(files, options = {}) {
  const allowedRoots = new Set(["package.json", "README.md", "LICENSE", "LICENSE.md"]);
  const unexpected = files.filter((file) => !allowedRoots.has(file) && !file.startsWith("dist/"));
  if (unexpected.length > 0) fail(`unexpected tarball entries: ${unexpected.join(", ")}`);
  for (const required of ["package.json", "dist/bin/nexora.js"]) {
    if (!files.includes(required)) fail(`tarball is missing ${required}`);
  }
  if (options.readmePresent === true && !files.includes("README.md")) {
    // npm always includes a package README; a missing entry means it was not there.
    fail("tarball is missing README.md");
  }
  for (const prefix of ["src/", "test/", "node_modules/"]) {
    if (files.some((file) => file.startsWith(prefix))) fail(`tarball contains ${prefix}`);
  }
  if (files.some((file) => file.includes("testkit"))) fail("tarball contains testkit files");
  return files;
}

/** Minimal CycloneDX 1.5 document: the package itself and no runtime components. */
export function buildSbom(pkg, options = {}) {
  const timestamp = options.timestamp ?? new Date().toISOString();
  const tarballSha256 = options.tarballSha256;
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      timestamp,
      tools: [{ vendor: "nexora", name: "release-gate", version: "1" }],
      component: {
        type: "library",
        "bom-ref": packagePurl(pkg),
        name: pkg.name,
        version: pkg.version,
        purl: packagePurl(pkg),
        licenses: pkg.license === undefined ? [] : [{ license: { id: pkg.license } }],
        ...(typeof tarballSha256 === "string" && /^[0-9a-f]{64}$/.test(tarballSha256)
          ? { hashes: [{ alg: "SHA-256", content: tarballSha256 }] }
          : {}),
      },
    },
    components: Object.entries(pkg.dependencies ?? {}).map(([name, version]) => ({
      type: "library",
      "bom-ref": dependencyPurl(name, version),
      name,
      version,
      purl: dependencyPurl(name, version),
    })),
  };
}
