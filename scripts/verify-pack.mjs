import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertDependencyLicenses,
  assertPackageMetadata,
  assertTarballFiles,
  buildSbom,
  runtimeDependencies,
} from "./release-metadata.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..");
const packageRoot = path.join(repositoryRoot, "packages", "nexora");
const packageManagerCli = process.env.npm_execpath;
const npmCli = findNpmCli();
const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-pack-"));
const packDirectory = path.join(temporaryRoot, "pack");
const installDirectory = path.join(temporaryRoot, "install");
const npmCacheDirectory = path.join(temporaryRoot, "npm-cache");
const MAX_TARBALL_BYTES = 5 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 20 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024;
const releaseMode = process.argv.includes("--release");

/**
 * Every package npm installed, including transitive ones. The budget keeps a
 * pathological tree from turning the release gate into a hang.
 */
async function collectInstalledPackages(root) {
  const packages = [];
  const budget = { seen: 0 };
  const walk = async (directory, depth) => {
    if (depth > 6 || budget.seen > 2_000) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name === ".bin") continue;
      const full = path.join(directory, entry.name);
      const manifest = path.join(full, "package.json");
      if (existsSync(manifest)) {
        budget.seen += 1;
        try {
          const pkg = JSON.parse(await readFile(manifest, "utf8"));
          packages.push({
            name: typeof pkg.name === "string" ? pkg.name : entry.name,
            version: typeof pkg.version === "string" ? pkg.version : "0.0.0",
            ...(pkg.license === undefined ? {} : { license: pkg.license }),
          });
        } catch {
          throw new Error(`Unreadable package manifest: ${manifest}`);
        }
        await walk(path.join(full, "node_modules"), depth + 1);
      } else {
        await walk(full, depth + 1);
      }
    }
  };
  await walk(root, 0);
  return packages;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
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

function runPackageManager(args) {
  assert(packageManagerCli, "Run this verification through pnpm verify:pack");
  return run(process.execPath, [packageManagerCli, ...args]);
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

function runInstalledCommand(executable, args) {
  if (process.platform === "win32") {
    assert(args.every((arg) => /^--[a-z-]+$/.test(arg)), "Windows shim arguments must be fixed flags");
    const commandProcessor = process.env.ComSpec ?? "cmd.exe";
    const commandLine = `call ${path.basename(executable)} ${args.join(" ")}`;
    return run(commandProcessor, ["/d", "/c", commandLine], {
      cwd: path.dirname(executable),
    });
  }

  return run(executable, args, { cwd: installDirectory });
}

try {
  runPackageManager(["clean"]);
  await rm(path.join(packageRoot, "dist"), { recursive: true, force: true });
  runPackageManager(["build"]);

  await mkdir(packDirectory, { recursive: true });
  await mkdir(installDirectory, { recursive: true });
  await mkdir(npmCacheDirectory, { recursive: true });
  await writeFile(
    path.join(installDirectory, "package.json"),
    `${JSON.stringify({ name: "nexora-pack-verification", private: true }, null, 2)}\n`,
  );

  const sourcePackage = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  const readmePresent = existsSync(path.join(packageRoot, "README.md"));
  // Order matches package.json because the installed manifest is compared as
  // JSON; the set itself lives next to the license gate so the tests share it.
  const allowedDependencies = runtimeDependencies;
  assertPackageMetadata(sourcePackage, { release: releaseMode, readmePresent, allowedDependencies });

  const packOutput = runNpm(["pack", "--json", "--pack-destination", packDirectory], {
    cwd: packageRoot,
  });
  const [packResult] = JSON.parse(packOutput);
  assert(packResult, "npm pack did not return a package result");

  assert(packResult.size <= MAX_TARBALL_BYTES, `Tarball exceeds ${MAX_TARBALL_BYTES} bytes`);
  assert(packResult.unpackedSize <= MAX_UNPACKED_BYTES, `Unpacked package exceeds ${MAX_UNPACKED_BYTES} bytes`);
  const oversizedFiles = packResult.files.filter((file) => file.size > MAX_SINGLE_FILE_BYTES);
  assert(
    oversizedFiles.length === 0,
    `Package files exceed ${MAX_SINGLE_FILE_BYTES} bytes: ${oversizedFiles.map((file) => file.path).join(", ")}`,
  );

  const filePaths = packResult.files.map((file) => file.path).sort();
  assertTarballFiles(filePaths, { readmePresent });
  assert(filePaths.includes("dist/bin/nexora.js"), "Tarball is missing dist/bin/nexora.js");
  assert(filePaths.includes("dist/cli/run-cli.js"), "Tarball is missing dist/cli/run-cli.js");
  // The TUI runtime is a build-time bundle, so a pack taken while it was being
  // rewritten would install cleanly and only fail when the surface is imported.
  assert(filePaths.includes("dist/tui/app.js"), `Tarball is missing dist/tui/app.js (tui entries: ${filePaths.filter((f) => f.includes("tui")).length}, total ${filePaths.length})`);
  assert(!filePaths.some((filePath) => filePath.includes("testkit")), "Tarball contains testkit files");
  assert(!filePaths.some((filePath) => filePath.startsWith("test/")), "Tarball contains tests");
  assert(!filePaths.some((filePath) => filePath.startsWith("src/")), "Tarball contains TypeScript source");

  const tarballPath = path.join(packDirectory, packResult.filename);
  const tarballSha256 = createHash("sha256").update(await readFile(tarballPath)).digest("hex");
  const sbomDirectory = path.join(repositoryRoot, ".cache", "release");
  await mkdir(sbomDirectory, { recursive: true });
  const sbomPath = path.join(
    sbomDirectory,
    `${packResult.name.replace(/^@[^/]+\//, "")}-${packResult.version}.sbom.cdx.json`,
  );
  const sbom = buildSbom(sourcePackage, { tarballSha256 });
  await writeFile(sbomPath, `${JSON.stringify(sbom, null, 2)}\n`);
  assert(
    sbom.components.length === Object.keys(allowedDependencies).length,
    "SBOM must list every runtime dependency",
  );
  assert(
    sbom.metadata.component.hashes[0].content === tarballSha256,
    "SBOM tarball hash does not match the packed artifact",
  );
  // A runtime dependency cannot be installed from an empty cache. Install once
  // with network to populate the cache, then prove the same tree reinstalls
  // offline from that cache.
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
  await rm(path.join(installDirectory, "node_modules"), { recursive: true, force: true });
  runNpm(
    [
      "install",
      "--offline",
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

  // Our own manifest is checked by assertPackageMetadata above; its license is a
  // release-mode decision, so the dependency scan covers only what we pull in.
  const installedPackages = (await collectInstalledPackages(path.join(installDirectory, "node_modules")))
    .filter((pkg) => pkg.name !== "@nexora-codeworks/nexora-code");
  const licensedCount = assertDependencyLicenses(installedPackages);

  const installedPackage = JSON.parse(
    await readFile(
      path.join(installDirectory, "node_modules", "@nexora-codeworks", "nexora-code", "package.json"),
      "utf8",
    ),
  );
  assert(installedPackage.name === "@nexora-codeworks/nexora-code", "Installed package name is invalid");
  assert(installedPackage.version === packResult.version, "Installed package version is invalid");
  assert(installedPackage.engines?.node === ">=22.13.1", "Installed package Node engine is invalid");
  assert(
    JSON.stringify(installedPackage.dependencies ?? {}) === JSON.stringify(allowedDependencies),
    "Installed package dependencies do not match the allowlist",
  );
  assert(installedPackage.bin?.nexora === "./dist/bin/nexora.js", "Installed package bin is invalid");
  assert(
    installedPackage.exports &&
      JSON.stringify(Object.keys(installedPackage.exports).sort()) ===
        JSON.stringify(["./app-server/experimental", "./jsonl/v1"]),
    "Installed package must expose only the jsonl/v1 and app-server/experimental subpaths",
  );
  const importBoundary = run(
    process.execPath,
    [
      "-e",
      "try{require.resolve('@nexora-codeworks/nexora-code/dist/cli/run-cli.js');process.exit(1)}catch(error){if(error?.code!=='ERR_PACKAGE_PATH_NOT_EXPORTED')throw error}",
    ],
    { cwd: installDirectory },
  );
  assert(importBoundary === "", "Internal package path unexpectedly produced output");

  const publicSurface = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        "const m = await import('@nexora-codeworks/nexora-code/jsonl/v1');",
        "const exported = Object.keys(m).sort().join(',');",
        "const expected = [",
        "'createJsonlV1Result','encodeJsonlV1Event','jsonlV1Protocol','jsonlV1Version',",
        "'projectPublicDraftToJsonlV1','projectTransportEventToJsonlV1'].sort().join(',');",
        "if (exported !== expected) { console.error(exported); process.exit(1); }",
        "if (m.jsonlV1Protocol !== 'nexora.jsonl' || m.jsonlV1Version !== 1) process.exit(1);",
        "process.stdout.write('ok');",
      ].join(""),
    ],
    { cwd: installDirectory },
  );
  assert(publicSurface === "ok", "Installed jsonl/v1 export does not match the public allowlist");

  const appServerSurface = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        "const m = await import('@nexora-codeworks/nexora-code/app-server/experimental');",
        "if (m.appServerProtocol !== 'nexora.app-server' || m.appServerRevision !== 1) process.exit(1);",
        "if (typeof m.AppServer !== 'function' || typeof m.snapshotFor !== 'function') process.exit(1);",
        "process.stdout.write('ok');",
      ].join(""),
    ],
    { cwd: installDirectory },
  );
  assert(appServerSurface === "ok", "Installed app-server/experimental export is not usable");

  // The TUI runtime is a self-contained bundle: importing it from the installed
  // package proves ink/react/yoga were vendored and no bare import remains.
  const installedTuiBundle = pathToFileURL(
    path.join(installDirectory, "node_modules", "@nexora-codeworks", "nexora-code", "dist", "tui", "app.js"),
  ).href;
  const tuiBundle = run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const m = await import(${JSON.stringify(installedTuiBundle)}); if (typeof m.renderTui !== 'function') process.exit(1); process.stdout.write('ok');`,
    ],
    { cwd: installDirectory },
  );
  assert(tuiBundle === "ok", "Installed TUI runtime bundle is not self-contained");

  const executable = path.join(
    installDirectory,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "nexora.cmd" : "nexora",
  );
  const help = runInstalledCommand(executable, ["--help"]);
  const version = runInstalledCommand(executable, ["--version"]);

  assert(help.includes("Usage:"), "Installed nexora --help output is invalid");
  assert(version === installedPackage.version, "Installed nexora --version does not match package version");
  const installedSchema = JSON.parse(run(process.execPath, [
    path.join(installDirectory, "node_modules", "@nexora-codeworks", "nexora-code", "dist", "bin", "nexora.js"),
    "config", "schema",
  ], { cwd: installDirectory }));
  // Compare against the source rather than a literal, so the gate survives a
  // schema version bump but still catches a tarball built from stale output.
  const expectedSchemaVersion = Number(
    /currentConfigSchemaVersion\s*=\s*(\d+)/.exec(
      await readFile(path.join(packageRoot, "src", "application", "config", "migrations.ts"), "utf8"),
    )?.[1],
  );
  assert(Number.isSafeInteger(expectedSchemaVersion), "Could not read the current config schema version");
  assert(installedSchema.additionalProperties === false && installedSchema.properties.schemaVersion.const === expectedSchemaVersion,
    "Installed config schema command is missing or invalid");

  console.log(`Verified ${packResult.filename}`);
  console.log(`Files: ${filePaths.length}`);
  console.log(`Tarball bytes: ${packResult.size}`);
  console.log(`Unpacked bytes: ${packResult.unpackedSize}`);
  console.log(`Installed command version: ${version}`);
  console.log(`Installed dependency packages: ${licensedCount} (licenses allowlisted)`);
  console.log(`Release gate: ${releaseMode ? "release" : "default (placeholder version allowed)"}`);
  console.log(`SBOM: ${sbomPath}`);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
