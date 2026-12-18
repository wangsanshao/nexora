#!/usr/bin/env node
/**
 * Install / run / uninstall smoke for the packed artifact.
 *
 * This is the local, reproducible evidence behind the support matrix's
 * "install, run, uninstall" claim. It takes the same npm tarball that
 * `verify-pack.mjs` produces, installs it into a clean directory, exercises
 * the installed CLI (`--version`, `--help`, `config schema`), then uninstalls
 * it and proves the bin and package directory are gone.
 *
 * It deliberately reuses the pieces that already exist rather than rebuilding
 * them:
 *   - the pack gate's CLI helpers (`findNpmCli`, the Windows `.cmd` shim logic)
 *     are the same shape as `verify-pack.mjs`;
 *   - the runtime dependency allowlist comes from `release-metadata.mjs`;
 *   - the artifact lands in `.cache/release/` next to the SBOM that
 *     `verify-pack.mjs` writes, so the two gates share one release directory.
 *
 * Unlike the published "reinstall from the registry" smoke in RELEASE.md, this
 * one installs from the local tarball, so it runs before any publish. The
 * three-platform registry reinstall remains a GitHub Actions job; this script
 * is the local half that proves the flow is reproducible on the developer
 * machine.
 *
 * Usage:
 *   pnpm smoke:install
 *   node scripts/install-smoke.mjs --json
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runtimeDependencies } from "./release-metadata.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..");
const packageRoot = path.join(repositoryRoot, "packages", "nexora");
const releaseDirectory = path.join(repositoryRoot, ".cache", "release");
const packageManagerCli = process.env.npm_execpath;
const npmCli = findNpmCli();

const jsonOnly = process.argv.includes("--json");

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Install smoke: ${message}`);
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
      ...options.env,
    },
    shell: false,
    windowsHide: true,
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      [
        `Command failed: ${command} ${args.join(" ")}`,
        result.signal ? `Signal: ${result.signal}` : undefined,
        result.stdout,
        result.stderr,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return result.stdout.trim();
}

function runBuild() {
  if (packageManagerCli) {
    return run(process.execPath, [packageManagerCli, "build"]);
  }
  return run("pnpm", ["build"]);
}

function findNpmCli() {
  const nodeDirectory = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDirectory, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeDirectory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeDirectory, "..", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const resolved = candidates.find(existsSync);
  assert(resolved, `Unable to locate npm CLI from ${process.execPath}`);
  return resolved;
}

function runNpm(args, options = {}) {
  return run(process.execPath, [npmCli, ...args], options);
}

/** Run an installed bin shim, accounting for the Windows `.cmd` wrapper. */
function runInstalledCommand(executable, args, cwd) {
  if (process.platform === "win32") {
    assert(args.every((arg) => /^--[a-z-]+$/.test(arg)), "Windows shim arguments must be fixed flags");
    const commandProcessor = process.env.ComSpec ?? "cmd.exe";
    const commandLine = `call ${path.basename(executable)} ${args.join(" ")}`;
    return run(commandProcessor, ["/d", "/c", commandLine], { cwd: path.dirname(executable) });
  }
  return run(executable, args, { cwd });
}

const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-smoke-"));
const installDirectory = path.join(temporaryRoot, "install");
const npmCacheDirectory = path.join(temporaryRoot, "npm-cache");

try {
  runBuild();

  const sourcePackage = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  await mkdir(releaseDirectory, { recursive: true });

  // Pack into the shared release directory so the smoke evidence sits next to
  // the SBOM that verify-pack writes for the same artifact.
  const packOutput = runNpm(["pack", "--json", "--pack-destination", releaseDirectory], {
    cwd: packageRoot,
  });
  const [packResult] = JSON.parse(packOutput);
  assert(packResult, "npm pack did not return a package result");
  const tarballPath = path.join(releaseDirectory, packResult.filename);

  await mkdir(installDirectory, { recursive: true });
  await writeFile(
    path.join(installDirectory, "package.json"),
    `${JSON.stringify({ name: "nexora-install-smoke", private: true }, null, 2)}\n`,
  );

  // Install from the local tarball, mirroring verify-pack's flags (including a
  // dedicated cache directory so the smoke never touches the global npm cache).
  runNpm(
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      "--cache",
      npmCacheDirectory,
      tarballPath,
    ],
    { cwd: installDirectory },
  );

  const installedPackagePath = path.join(
    installDirectory,
    "node_modules",
    "@nexora-codeworks",
    "nexora-code",
  );
  const installedPackage = JSON.parse(await readFile(path.join(installedPackagePath, "package.json"), "utf8"));
  assert(installedPackage.name === "@nexora-codeworks/nexora-code", "Installed package name is invalid");
  assert(installedPackage.version === packResult.version, "Installed package version is invalid");
  assert(
    JSON.stringify(installedPackage.dependencies ?? {}) === JSON.stringify(runtimeDependencies),
    "Installed package dependencies do not match the runtime allowlist",
  );

  const binName = process.platform === "win32" ? "nexora.cmd" : "nexora";
  const executable = path.join(installDirectory, "node_modules", ".bin", binName);
  assert(existsSync(executable), "Installed bin shim is missing");

  // Exercise the installed CLI exactly the way the release smoke describes.
  const version = runInstalledCommand(executable, ["--version"], installDirectory);
  const help = runInstalledCommand(executable, ["--help"], installDirectory);
  const schemaJson = run(
    process.execPath,
    [path.join(installedPackagePath, "dist", "bin", "nexora.js"), "config", "schema"],
    { cwd: installDirectory },
  );
  const schema = JSON.parse(schemaJson);

  assert(version === installedPackage.version, `--version returned ${version}, expected ${installedPackage.version}`);
  assert(help.includes("Usage:"), "--help output is invalid");
  assert(
    schema.additionalProperties === false && typeof schema.properties?.schemaVersion?.const === "number",
    "config schema command is missing or invalid",
  );

  // Uninstall and prove the package directory and bin shim are both gone.
  runNpm(["uninstall", "--no-audit", "--no-fund", "--package-lock=false", "--cache", npmCacheDirectory, "@nexora-codeworks/nexora-code"], {
    cwd: installDirectory,
  });
  assert(!existsSync(installedPackagePath), "Uninstall left the package directory behind");
  assert(!existsSync(executable), "Uninstall left the bin shim behind");
  const manifestAfterUninstall = JSON.parse(await readFile(path.join(installDirectory, "package.json"), "utf8"));
  assert(
    (manifestAfterUninstall.dependencies ?? {})["@nexora-codeworks/nexora-code"] === undefined,
    "Uninstall left a dangling dependency entry",
  );

  const report = {
    schema: "nexora.install-smoke.v1",
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    packageName: installedPackage.name,
    version: installedPackage.version,
    tarball: path.relative(repositoryRoot, tarballPath),
    checks: {
      install: "ok",
      version: "ok",
      help: "ok",
      configSchema: "ok",
      uninstall: "ok",
    },
  };
  const reportPath = path.join(releaseDirectory, "install-smoke-result.json");
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  if (jsonOnly) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`Install smoke passed\n`);
    process.stdout.write(`  package:  ${report.packageName}@${report.version}\n`);
    process.stdout.write(`  tarball: ${report.tarball}\n`);
    process.stdout.write(`  install: ok (${installedPackage.version} installed from local tarball)\n`);
    process.stdout.write(`  run:     ok (--version, --help, config schema)\n`);
    process.stdout.write(`  uninstall: ok (package directory and bin shim removed)\n`);
    process.stdout.write(`  report:  ${path.relative(repositoryRoot, reportPath)}\n`);
  }
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
