import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, lstat, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { execa } from "execa";

type RgProbe =
  | { status: "available"; executable: string; trust: "explicit" | "root-owned-system"; version: string }
  | { status: "access-denied"; candidate: string }
  | { status: "missing" }
  | { status: "nonzero"; exitCode: number | undefined }
  | { status: "resolution-error"; candidate: string; errorCode: string }
  | { status: "spawn-error"; errorCode: string }
  | { status: "unsupported-version"; firstLine: string }
  | { status: "untrusted-executable"; candidate: string };

type Resolution =
  | { status: "trusted"; executable: string; trust: "explicit" | "root-owned-system" }
  | Exclude<RgProbe, { status: "available" | "nonzero" | "spawn-error" | "unsupported-version" }>;

const probe = await probeRg(process.env.PATH, process.env.NEXORA_TRUSTED_RG_PATH);
const missing = await probeRg("", undefined);
assert.deepEqual(missing, { status: "missing" });

if (process.platform !== "win32") {
  const untrustedRoot = await mkdtemp(path.join(tmpdir(), "nexora-untrusted-rg-"));
  try {
    const fakeRg = path.join(untrustedRoot, "rg");
    await writeFile(fakeRg, "#!/bin/sh\nprintf 'ripgrep 99.0.0\\n'\n", { mode: 0o700 });
    const untrusted = await probeRg(untrustedRoot, undefined);
    assert.equal(untrusted.status, "untrusted-executable");
  } finally {
    await rm(untrustedRoot, { recursive: true, force: true });
  }
}

let searchVerified = false;
if (probe.status === "available") {
  const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-rg-spike-"));
  try {
    const pattern = "needle;$(not-a-command)&你好";
    await writeFile(path.join(temporaryRoot, "fixture.txt"), `${pattern}\nother\n`);
    const result = await execa(
      probe.executable,
      ["--no-config", "--json", "--fixed-strings", "--max-count", "5", "--", pattern, temporaryRoot],
      {
        env: trustedRgEnvironment(),
        maxBuffer: 1024 * 1024,
        reject: false,
        shell: false,
      },
    );
    assert.equal(result.exitCode, 0);
    const events = result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string });
    assert(events.some((event) => event.type === "match"));
    searchVerified = true;
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

console.log(
  JSON.stringify(
    {
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      systemRg: probe,
      missingPathDiagnostic: "ripgrep missing; no automatic download",
      structuredArgv: searchVerified,
      configDisabled: true,
      trustedExecutableRequired: true,
      outputCapBytes: 1024 * 1024,
      productDecision:
        probe.status === "available"
          ? "trusted absolute system rg may be an optional acceleration backend"
          : "doctor reports the exact probe status; product must use a bounded owned fallback or disable search explicitly",
      bundledBinary: false,
      automaticDownload: false,
    },
    null,
    2,
  ),
);

async function probeRg(pathValue: string | undefined, explicitPath: string | undefined): Promise<RgProbe> {
  const resolution = await resolveRgExecutable(pathValue, explicitPath);
  if (resolution.status !== "trusted") {
    return resolution;
  }
  const result = await execa(resolution.executable, ["--no-config", "--version"], {
    env: trustedRgEnvironment(),
    maxBuffer: 64 * 1024,
    reject: false,
    shell: false,
  });
  if (result.failed && result.exitCode === undefined) {
    return { status: "spawn-error", errorCode: readErrorCode(result.cause ?? result) ?? "unknown" };
  }
  if (result.exitCode !== 0) {
    return { status: "nonzero", exitCode: result.exitCode };
  }
  const firstLine = result.stdout.split("\n", 1)[0] ?? "";
  const version = /^ripgrep\s+(\d+\.\d+\.\d+)/.exec(firstLine)?.[1];
  if (!version) {
    return { status: "unsupported-version", firstLine };
  }
  return {
    status: "available",
    executable: resolution.executable,
    trust: resolution.trust,
    version,
  };
}

async function resolveRgExecutable(
  pathValue: string | undefined,
  explicitPath: string | undefined,
): Promise<Resolution> {
  if (explicitPath) {
    if (!path.isAbsolute(explicitPath)) {
      return { status: "resolution-error", candidate: explicitPath, errorCode: "path-not-absolute" };
    }
    return await validateCandidate(explicitPath, "explicit");
  }
  if (!pathValue) {
    return { status: "missing" };
  }
  const executableNames = process.platform === "win32" ? ["rg.exe"] : ["rg"];
  let firstProblem: Resolution | undefined;
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory || !path.isAbsolute(directory)) {
      continue;
    }
    for (const executableName of executableNames) {
      const candidate = path.join(directory, executableName);
      const validated = await validateCandidate(candidate, "root-owned-system");
      if (validated.status === "trusted") {
        return validated;
      }
      if (validated.status !== "missing" && firstProblem === undefined) {
        firstProblem = validated;
      }
    }
  }
  return firstProblem ?? { status: "missing" };
}

async function validateCandidate(
  candidate: string,
  trust: "explicit" | "root-owned-system",
): Promise<Resolution> {
  try {
    await access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
  } catch (error) {
    const code = readErrorCode(error);
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    if (code === "EACCES" || code === "EPERM") {
      return { status: "access-denied", candidate };
    }
    return { status: "resolution-error", candidate, errorCode: code ?? "unknown" };
  }

  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    return { status: "resolution-error", candidate, errorCode: readErrorCode(error) ?? "unknown" };
  }
  if (trust === "explicit") {
    return { status: "trusted", executable: resolved, trust };
  }
  if (process.platform === "win32" || isInside(process.cwd(), resolved)) {
    return { status: "untrusted-executable", candidate: resolved };
  }
  try {
    const fileMetadata = await lstat(resolved);
    if (
      !fileMetadata.isFile() ||
      fileMetadata.uid !== 0 ||
      (fileMetadata.mode & 0o022) !== 0 ||
      !(await hasTrustedRootOwnedAncestors(path.dirname(resolved)))
    ) {
      return { status: "untrusted-executable", candidate: resolved };
    }
  } catch (error) {
    return {
      status: "resolution-error",
      candidate: resolved,
      errorCode: readErrorCode(error) ?? "unknown",
    };
  }
  return { status: "trusted", executable: resolved, trust };
}

async function hasTrustedRootOwnedAncestors(directory: string): Promise<boolean> {
  let current = path.resolve(directory);
  while (true) {
    const metadata = await stat(current);
    if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o022) !== 0) {
      return false;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return true;
    }
    current = parent;
  }
}

function trustedRgEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name !== "RIPGREP_CONFIG_PATH"),
  );
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function readErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof Reflect.get(error, "code") === "string"
    ? (Reflect.get(error, "code") as string)
    : undefined;
}
