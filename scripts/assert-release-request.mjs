/**
 * Runtime guard for a manually dispatched release workflow.
 *
 * Kept as a script rather than inline shell so the workflow inputs never get
 * interpolated into a command line.
 */

function fail(message) {
  console.error(`Release request rejected: ${message}`);
  process.exit(1);
}

const semverPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

if (process.env.INPUT_CONFIRM !== "publish") fail('confirm input must be exactly "publish"');

const requested = process.env.INPUT_VERSION;
if (typeof requested !== "string" || !semverPattern.test(requested)) fail("version input must be a semver string");
if (requested === "0.0.0") fail("version must not be the placeholder 0.0.0");

const manifest = await import("node:fs").then(({ readFileSync }) =>
  JSON.parse(readFileSync(new URL("../packages/nexora/package.json", import.meta.url), "utf8")),
);
if (manifest.version !== requested) {
  fail(`requested version ${requested} does not match packages/nexora/package.json (${manifest.version})`);
}

const repository = manifest.repository;
const expected = "git+https://github.com/wangsanshao/nexora.git";
if (repository?.url !== expected || repository?.directory !== "packages/nexora") {
  fail("package repository must point at this repository and directory");
}

console.log(`Release request accepted: ${manifest.name}@${requested}`);
