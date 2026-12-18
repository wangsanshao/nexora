import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  allowedDependencyLicenses,
  assertDependencyLicenses,
  dependencyPurl,
  assertPackageMetadata,
  assertTarballFiles,
  buildSbom,
  packagePurl,
  runtimeDependencies,
} from "../../../../scripts/release-metadata.mjs";

const allowedDependencies = runtimeDependencies;

const realPackage = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

function releaseReady(): Record<string, unknown> {
  return {
    ...structuredClone(realPackage),
    version: "1.2.3",
    license: "MIT",
  };
}

describe("release metadata gate", () => {
  it("accepts the shipped package in default mode", () => {
    expect(() => assertPackageMetadata(realPackage, { readmePresent: true, allowedDependencies })).not.toThrow();
    expect(realPackage).toMatchObject({
      publishConfig: { access: "public", provenance: true },
      repository: { type: "git", directory: "packages/nexora" },
    });
  });

  it("accepts release mode with the decided version and license, still requiring README", () => {
    // Version (0.0.1-beta.0) and license (Apache-2.0) are now decided, so the
    // real package passes release mode; the remaining blocker is a missing README.
    expect(() => assertPackageMetadata(realPackage, { release: true, readmePresent: true, allowedDependencies })).not.toThrow();
    expect(() => assertPackageMetadata(realPackage, { release: true, readmePresent: false, allowedDependencies })).toThrow(/README/);
    expect(() => assertPackageMetadata(releaseReady(), { release: true, readmePresent: false, allowedDependencies })).toThrow(/README/);
    expect(() => assertPackageMetadata(releaseReady(), { release: true, readmePresent: true, allowedDependencies })).not.toThrow();
  });

  it("rejects a missing provenance flag, repository or closed surface", () => {
    const noProvenance = structuredClone(realPackage);
    (noProvenance["publishConfig"] as Record<string, unknown>)["provenance"] = false;
    expect(() => assertPackageMetadata(noProvenance, { allowedDependencies })).toThrow(/provenance/);

    const wrongRepository = structuredClone(realPackage);
    (wrongRepository["repository"] as Record<string, unknown>)["url"] = "git+https://example.com/x.git";
    expect(() => assertPackageMetadata(wrongRepository, { allowedDependencies })).toThrow(/repository\.url/);

    const openExports = structuredClone(realPackage);
    (openExports["exports"] as Record<string, unknown>)["."] = "./dist/index.js";
    expect(() => assertPackageMetadata(openExports, { allowedDependencies })).toThrow(/exports/);

    const withDependency = structuredClone(realPackage);
    withDependency["dependencies"] = { ...allowedDependencies, "left-pad": "1.0.0" };
    delete (withDependency["dependencies"] as Record<string, string>)["ajv"];
    expect(() => assertPackageMetadata(withDependency, { allowedDependencies })).toThrow(/allowlisted/);

    const wrongVersion = structuredClone(realPackage);
    (wrongVersion["dependencies"] as Record<string, string>)["openai"] = "7.50.0";
    expect(() => assertPackageMetadata(wrongVersion, { allowedDependencies })).toThrow(/allowlisted/);

    const wrongFiles = structuredClone(realPackage);
    wrongFiles["files"] = ["dist", "src"];
    expect(() => assertPackageMetadata(wrongFiles, { allowedDependencies })).toThrow(/files/);
  });

  it("rejects a tarball that leaks source, tests or unexpected roots", () => {
    expect(() => assertTarballFiles(["package.json", "README.md", "dist/bin/nexora.js"], { readmePresent: true })).not.toThrow();
    expect(() => assertTarballFiles(["package.json", "dist/bin/nexora.js", "src/cli.ts"])).toThrow(/src\//);
    expect(() => assertTarballFiles(["package.json", "dist/bin/nexora.js", "test/a.ts"])).toThrow(/test\//);
    expect(() => assertTarballFiles(["package.json", "dist/bin/nexora.js", "spikes/x.js"])).toThrow(/unexpected/);
    expect(() => assertTarballFiles(["package.json", "dist/bin/nexora.js"], { readmePresent: true })).toThrow(/README/);
    expect(() => assertTarballFiles(["package.json", "README.md"])).toThrow(/dist\/bin/);
  });

  it("builds a CycloneDX document with the package, its dependency and the artifact hash", () => {
    const hash = "a".repeat(64);
    const sbom = buildSbom(releaseReady(), { timestamp: "2026-11-04T00:00:00.000Z", tarballSha256: hash });

    expect(sbom).toMatchObject({ bomFormat: "CycloneDX", specVersion: "1.5", version: 1 });
    // Every runtime dependency appears, and nothing else does.
    expect(sbom.components.map((component) => component.purl).sort()).toEqual(
      Object.entries(allowedDependencies)
        .map(([name, version]) => dependencyPurl(name, version))
        .sort(),
    );
    expect(sbom.components).toHaveLength(Object.keys(allowedDependencies).length);
    expect(sbom.metadata.timestamp).toBe("2026-11-04T00:00:00.000Z");
    expect(sbom.metadata.component).toMatchObject({
      type: "library",
      name: "@nexora-codeworks/nexora-code",
      version: "1.2.3",
      purl: "pkg:npm/%40nexora-codeworks/nexora-code@1.2.3",
      licenses: [{ license: { id: "MIT" } }],
      hashes: [{ alg: "SHA-256", content: hash }],
    });
    expect(packagePurl({ name: "@scope/name", version: "0.0.1" })).toBe("pkg:npm/%40scope/name@0.0.1");
  });

  it("omits license and hashes when they are not available", () => {
    const pkg = { ...releaseReady(), license: undefined };
    const sbom = buildSbom(pkg, { timestamp: "2026-11-04T00:00:00.000Z" });
    expect(sbom.metadata.component.licenses).toEqual([]);
    expect(sbom.metadata.component.hashes).toBeUndefined();
    expect(buildSbom(pkg, { tarballSha256: "not-a-hash" }).metadata.component.hashes).toBeUndefined();
  });

  it("requires every installed package to carry an allowlisted license", () => {
    expect(assertDependencyLicenses([
      { name: "openai", version: "7.51.0", license: "Apache-2.0" },
      { name: "ajv", version: "8.20.0", license: "MIT" },
      { name: "shim", version: "1.0.0", license: { type: "ISC" } },
    ])).toBe(3);

    // A copyleft or missing license fails the gate instead of being ignored.
    for (const entry of [
      { name: "copyleft", version: "1.0.0", license: "GPL-3.0" },
      { name: "unknown", version: "1.0.0" },
      { name: "stringly", version: "1.0.0", license: { type: "AGPL-3.0" } },
    ]) {
      expect(() => assertDependencyLicenses([entry])).toThrow(/license/);
    }

    // The published allowlist itself must stay permissive-only.
    expect(allowedDependencyLicenses).not.toContain("GPL-3.0");
    expect(allowedDependencyLicenses).toContain("Apache-2.0");
  });
});
