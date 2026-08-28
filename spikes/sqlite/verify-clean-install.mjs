import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const spikeDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(spikeDirectory, "../..");
const rootPackage = JSON.parse(await readFile(path.join(repositoryRoot, "package.json"), "utf8"));
const version = rootPackage.devDependencies?.["better-sqlite3"];
const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-sqlite-install-"));
const installDirectory = path.join(temporaryRoot, "install");
const npmCacheDirectory = path.join(temporaryRoot, "npm-cache");

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function findNpmCli() {
  const nodeDirectory = path.dirname(process.execPath);
  const candidates = [
    process.env.NEXORA_NPM_CLI,
    path.join(nodeDirectory, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeDirectory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeDirectory, "..", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const resolved = candidates.find((candidate) => typeof candidate === "string" && existsSync(candidate));
  assert(resolved, `Unable to locate npm CLI from ${process.execPath}`);
  return resolved;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
    },
    shell: false,
    windowsHide: true,
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error([`Command failed: ${command} ${args.join(" ")}`, result.stdout, result.stderr].filter(Boolean).join("\n"));
  }
  return result.stdout.trim();
}

try {
  assert(typeof version === "string", "better-sqlite3 must be pinned in root devDependencies");
  await mkdir(installDirectory, { recursive: true });
  await mkdir(npmCacheDirectory, { recursive: true });
  await writeFile(
    path.join(installDirectory, "package.json"),
    `${JSON.stringify({ name: "nexora-sqlite-install-spike", private: true }, null, 2)}\n`,
  );

  run(
    process.execPath,
    [
      findNpmCli(),
      "install",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      "--cache",
      npmCacheDirectory,
      `better-sqlite3@${version}`,
    ],
    { cwd: installDirectory },
  );

  const sqliteVersion = run(
    process.execPath,
    [
      "-e",
      "const Database=require('better-sqlite3');const db=new Database(':memory:');const version=db.prepare('select sqlite_version() version').get().version;db.close();process.stdout.write(version);",
    ],
    { cwd: installDirectory },
  );
  assert(/^3\.\d+\.\d+$/.test(sqliteVersion), `Unexpected SQLite version: ${sqliteVersion}`);
  console.log(`Verified better-sqlite3@${version} clean install on ${process.platform}/${process.arch} Node ${process.version}`);
  console.log(`SQLite version: ${sqliteVersion}`);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
