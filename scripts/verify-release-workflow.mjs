/**
 * Static guard for the release workflow.
 *
 * GitHub Actions cannot be exercised locally, so the safety properties that
 * matter are asserted against the workflow text: manual trigger only, read-only
 * default permissions, OIDC only inside a protected publish job, pinned actions,
 * no long-lived token and the local release gate before `npm publish`.
 */

import { readFileSync } from "node:fs";

const workflowPath = new URL("../.github/workflows/release.yml", import.meta.url);
// A Windows checkout with core.autocrlf=true translates the workflow's `\n`
// into `\r\n`, which would defeat every `\n`-based assertion below (the `on:\n`
// trigger match, the trailing-newline check, the per-line splits and `join("\n")`).
// Normalize once here so the guard is line-ending agnostic on every platform.
const workflow = readFileSync(workflowPath, "utf8").replace(/\r\n/g, "\n");
const lines = workflow.split("\n");

function fail(message) {
  throw new Error(`Release workflow: ${message}`);
}

function requireMatch(pattern, message) {
  if (!pattern.test(workflow)) fail(message);
}

function jobBlock(name) {
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) fail(`missing job ${name}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {2}[a-zA-Z0-9_-]+:$/.test(lines[index]) && !lines[index].startsWith("    ")) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end);
}

if (!workflow.endsWith("\n")) fail("file must end with a newline");
if (workflow.includes("\t")) fail("YAML must not contain tab indentation");

// Manual trigger only. A push or pull_request trigger would publish by accident.
for (const line of lines) {
  if (/^ {2}(push|pull_request|pull_request_target|schedule|release|workflow_run):/.test(line)) {
    fail(`unexpected trigger: ${line.trim()}`);
  }
}
requireMatch(/^on:\n {2}workflow_dispatch:/m, "only workflow_dispatch may start a release");

function inputBlock(name) {
  const start = lines.findIndex((line) => line === `      ${name}:`);
  if (start === -1) fail(`missing workflow_dispatch input ${name}`);
  const block = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (!lines[index].startsWith("        ")) break;
    block.push(lines[index]);
  }
  return block;
}
if (!inputBlock("confirm").includes("        required: true")) fail("confirm input must be required");
if (!inputBlock("version").includes("        required: true")) fail("version input must be required");
const distTag = inputBlock("dist-tag");
if (!distTag.includes("        required: true")) fail("dist-tag input must be required");
if (!distTag.includes("        type: choice")) fail("dist-tag input must be a choice");
if (!distTag.includes("        default: beta")) fail("dist-tag input must default to beta");
if (!distTag.includes("          - beta") || !distTag.includes("          - latest")) {
  fail("dist-tag input must offer beta and latest options");
}

// Default permissions must be read-only; OIDC belongs to the publish job only.
const permissionsIndex = lines.indexOf("permissions:");
if (permissionsIndex === -1) fail("missing top-level permissions");
if (lines[permissionsIndex + 1]?.trim() !== "contents: read") fail("top-level permissions must be contents: read");
const publish = jobBlock("publish");
const publishText = publish.join("\n");
if (!publishText.includes("    environment: npm-release")) fail("publish job must use the npm-release environment");
if (!/ {6}id-token: write/.test(publishText)) fail("publish job must request id-token: write");
if (/ {6}contents: (write|read)/.test(publishText) === false) fail("publish job must declare contents: read");
if (!publishText.includes("actions/checkout@") || !publishText.includes("actions/setup-node@")) {
  fail("publish job must check out and set up Node");
}

// Every action must be pinned to a full commit SHA.
for (const line of lines) {
  const match = /^\s*uses:\s*(\S+)/.exec(line);
  if (match === null) continue;
  const reference = match[1];
  if (!/@[0-9a-f]{40}$/.test(reference)) fail(`action is not pinned to a SHA: ${reference}`);
  if (!/# v\d+/.test(line)) fail(`pinned action is missing a version comment: ${reference}`);
}

// No long-lived credentials, ever.
for (const forbidden of ["NPM_TOKEN", "NODE_AUTH_TOKEN", "--otp", "npm login"]) {
  if (workflow.includes(forbidden)) fail(`workflow must not use ${forbidden}`);
}
const publishCount = (workflow.match(/npm publish/g) ?? []).length;
if (publishCount !== 1) fail("exactly one npm publish invocation is required");
requireMatch(/npm publish --provenance --access public/, "publish must request provenance and public access");
if (!workflow.includes("--tag ${{ inputs.dist-tag }}")) {
  fail("publish must use the parameterized dist-tag input");
}

// The local gates must run before the publish step.
const gateIndex = lines.findIndex((line) => line.includes("pnpm verify:pack -- --release"));
const publishIndex = lines.findIndex((line) => line.includes("npm publish --provenance --access public"));
if (gateIndex === -1) fail("the --release pack gate is missing");
if (publishIndex === -1 || gateIndex > publishIndex) fail("the --release pack gate must run before publish");
if (!lines.some((line) => line.includes("pnpm check"))) fail("the full check must run before publish");
if (!lines.some((line) => line.includes("node scripts/assert-release-request.mjs"))) fail("release inputs must be validated by script");
if (!lines.some((line) => line.includes("INPUT_VERSION"))) fail("release inputs must be passed as environment variables");

// Trusted publishing needs a recent npm; assert the pinned floor instead of
// relying on whichever npm the runner image happens to ship.
const npmPin = /npm install --global npm@(\d+)\.(\d+)\.(\d+)/.exec(workflow);
if (npmPin === null) fail("workflow must pin the npm version it publishes with");
const [, major, minor, patch] = npmPin.map(Number);
if (major < 11 || (major === 11 && (minor < 5 || (minor === 5 && patch < 1)))) {
  fail(`npm ${major}.${minor}.${patch} predates trusted publishing (>= 11.5.1)`);
}

// The package must actually opt into provenance, otherwise the flag changes nothing.
const manifest = JSON.parse(readFileSync(new URL("../packages/nexora/package.json", import.meta.url), "utf8"));
if (manifest.publishConfig?.provenance !== true) fail("packages/nexora/package.json must set publishConfig.provenance");
if (manifest.publishConfig?.access !== "public") fail("packages/nexora/package.json must publish with public access");

// And this guard must itself run in CI.
const rootManifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (!String(rootManifest.scripts?.check ?? "").includes("verify:release-workflow")) {
  fail("pnpm check must run verify:release-workflow");
}

console.log("Release workflow verified: manual trigger, OIDC in a protected job, pinned actions, no long-lived token.");
