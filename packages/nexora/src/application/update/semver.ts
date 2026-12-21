/**
 * Dependency-free SemVer 2.0.0 comparison.
 *
 * Build metadata is ignored for precedence. `v`-prefixed versions are accepted
 * because npm metadata and hand-written inputs both use them.
 */

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
  readonly build: readonly string[];
}

const semverPattern = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;
const numericPattern = /^\d+$/u;

function parseIdentifier(raw: string, kind: "prerelease" | "build"): string | number {
  if (numericPattern.test(raw)) {
    if (kind === "prerelease" && raw.length > 1 && raw.startsWith("0")) throw new TypeError("invalid semver");
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) throw new TypeError("invalid semver");
    return kind === "prerelease" ? value : raw;
  }
  return raw;
}

export function parseSemver(version: string): ParsedSemver {
  if (typeof version !== "string" || version.length > 256) throw new TypeError("invalid semver");
  const match = semverPattern.exec(version);
  if (!match) throw new TypeError("invalid semver");
  const majorRaw = match[1]!;
  const minorRaw = match[2]!;
  const patchRaw = match[3]!;
  for (const part of [majorRaw, minorRaw, patchRaw]) {
    if (part.length > 1 && part.startsWith("0")) throw new TypeError("invalid semver");
  }
  const major = Number(majorRaw);
  const minor = Number(minorRaw);
  const patch = Number(patchRaw);
  if (![major, minor, patch].every((value) => Number.isSafeInteger(value))) throw new TypeError("invalid semver");
  const prerelease = match[4] === undefined
    ? []
    : match[4].split(".").map((identifier) => parseIdentifier(identifier, "prerelease"));
  const build = match[5] === undefined
    ? []
    : match[5].split(".").map((identifier) => parseIdentifier(identifier, "build") as string);
  return { major, minor, patch, prerelease, build };
}

export function isPrereleaseVersion(version: string): boolean {
  return parseSemver(version).prerelease.length > 0;
}

function comparePrerelease(left: readonly (string | number)[], right: readonly (string | number)[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  // A version without prerelease identifiers has higher precedence.
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
    // Numeric identifiers always have lower precedence than non-numeric ones.
    if (typeof a === "number") return -1;
    if (typeof b === "number") return 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

/** Returns -1, 0 or 1. Throws TypeError for versions that are not valid SemVer. */
export function compareSemver(left: string, right: string): -1 | 0 | 1 {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease) as -1 | 0 | 1;
}

/** True only when `candidate` has strictly higher precedence than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) > 0;
}
