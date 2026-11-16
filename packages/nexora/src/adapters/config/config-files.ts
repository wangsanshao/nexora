import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { currentConfigSchemaVersion } from "../../application/config/migrations.js";
import { ConfigError, parseConfigDocument, type ConfigPatch } from "../../application/config/schema.js";
import { assertSafeStatePath } from "../persistence/state-directory.js";
import { parseJsonc } from "./jsonc.js";
import { parseToml } from "./toml.js";

export const maximumConfigFileBytes = 128 * 1024;
export const maximumTrustEntries = 1024;

/** A layer is stored as exactly one of these files; both at once is a configuration error. */
export const configFileNames = ["config.jsonc", "config.toml"] as const;
export type ConfigFileName = (typeof configFileNames)[number];
export type ConfigFileFormat = "jsonc" | "toml";

export function configFileFormat(name: ConfigFileName): ConfigFileFormat {
  return name === "config.toml" ? "toml" : "jsonc";
}

export interface ProjectConfigIdentity {
  readonly workspaceRoot: string;
  readonly configPath: string;
  readonly hash: string;
}

export interface ConfigFileOptions {
  readonly homeDirectory?: string;
  readonly workspaceRoot: string;
}

export interface LoadedConfigFiles {
  readonly user?: ConfigPatch;
  readonly project?: ConfigPatch;
  readonly projectIdentity: ProjectConfigIdentity | null;
  readonly trust: "absent" | "untrusted" | "trusted";
  /** Which file format each present layer was read from; absent layers are omitted. */
  readonly formats?: { readonly user?: ConfigFileFormat; readonly project?: ConfigFileFormat };
}

export interface TrustDocument {
  readonly schemaVersion: 1;
  readonly entries: readonly ProjectConfigIdentity[];
}

export interface ConfigFileSnapshot {
  readonly bytes: Buffer;
  readonly text: string;
}

export interface ConfigLayerFile {
  readonly name: ConfigFileName;
  readonly snapshot: ConfigFileSnapshot;
}

export function configFileError(): ConfigError {
  return new ConfigError("CONFIG_INVALID");
}

export function configurationHome(homeDirectory: string = homedir()): string {
  try {
    assertSafeStatePath(homeDirectory);
    const root = realpathSync(homeDirectory);
    assertConfigDirectory(root, false);
    return root;
  } catch (error) {
    // An unsupported schema version is a version fact, not a malformed file:
    // keeping that code lets an operator tell "upgrade nexora" apart from
    // "fix the document". Every other failure stays a generic config error.
    if (error instanceof ConfigError && error.code === "CONFIG_SCHEMA_UNSUPPORTED") throw error;
    throw configFileError();
  }
}

export function canonicalWorkspace(workspaceRoot: string): string {
  try {
    const root = realpathSync(workspaceRoot);
    assertConfigDirectory(root, false);
    return root;
  } catch (error) {
    // An unsupported schema version is a version fact, not a malformed file:
    // keeping that code lets an operator tell "upgrade nexora" apart from
    // "fix the document". Every other failure stays a generic config error.
    if (error instanceof ConfigError && error.code === "CONFIG_SCHEMA_UNSUPPORTED") throw error;
    throw configFileError();
  }
}

export function assertConfigDirectory(directory: string, privateDirectory: boolean): Stats {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw configFileError();
  assertPermissions(stat, privateDirectory);
  return stat;
}

function assertPermissions(stat: Stats, privatePath: boolean): void {
  if (process.platform === "win32") return;
  if ((stat.mode & (privatePath ? 0o077 : 0o002)) !== 0) throw configFileError();
  if (privatePath && (typeof process.getuid !== "function" || stat.uid !== process.getuid())) {
    throw configFileError();
  }
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameFile(left: Stats, right: Stats): boolean {
  return sameIdentity(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs && left.mode === right.mode && left.uid === right.uid && left.nlink === right.nlink;
}

function optionalStat(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/** Reads only a direct child of .nexora, with a bounded descriptor and path revalidation. */
export function readConfigFile(root: string, name: string, privateFile: boolean): ConfigFileSnapshot | null {
  let fd: number | undefined;
  try {
    if (!["config.jsonc", "config.toml", "trust.json", "trust.json.bak"].includes(name)) throw configFileError();
    const rootBefore = assertConfigDirectory(root, false);
    const directory = path.join(root, ".nexora");
    if (!optionalStat(directory)) return null;
    const directoryBefore = assertConfigDirectory(directory, privateFile);
    const filePath = path.join(directory, name);
    const before = optionalStat(filePath);
    if (!before) return null;
    const assertFile = (stat: Stats): void => {
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maximumConfigFileBytes) {
        throw configFileError();
      }
      assertPermissions(stat, privateFile);
    };
    assertFile(before);
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    assertFile(opened);
    if (!sameFile(before, opened)) throw configFileError();
    const buffer = Buffer.alloc(opened.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = readSync(fd, buffer, count, buffer.length - count, count);
      if (read === 0) break;
      count += read;
    }
    const after = fstatSync(fd);
    assertFile(after);
    if (count !== opened.size || !sameFile(opened, after) || !sameFile(after, lstatSync(filePath)) ||
      !sameIdentity(directoryBefore, assertConfigDirectory(directory, privateFile)) ||
      !sameIdentity(rootBefore, assertConfigDirectory(root, false))) {
      throw configFileError();
    }
    const bytes = buffer.subarray(0, count);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { bytes, text };
  } catch {
    throw configFileError();
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        throw configFileError();
      }
    }
  }
}

/**
 * Reads the single configuration file of a layer. Having both formats side by
 * side is rejected rather than resolved: silently preferring one would let a
 * stray file hide (or smuggle in) settings the operator is not looking at.
 */
export function readConfigLayer(root: string, privateFile: boolean): ConfigLayerFile | null {
  const found: ConfigLayerFile[] = [];
  for (const name of configFileNames) {
    const snapshot = readConfigFile(root, name, privateFile);
    if (snapshot !== null) found.push({ name, snapshot });
  }
  if (found.length > 1) throw configFileError();
  return found[0] ?? null;
}

/** Parses a layer file in its own syntax and hands it to the shared schema entry point. */
export function parseConfigLayer(file: ConfigLayerFile): ConfigPatch {
  if (file.name === "config.jsonc") return parseConfigDocument(parseJsonc(file.snapshot.text));
  const document = parseToml(file.snapshot.text);
  // Codex-style TOML has no schemaVersion; a missing one means "current".
  // An explicit value goes through the normal version rules untouched.
  if (!record(document)) throw configFileError();
  return parseConfigDocument(Object.hasOwn(document, "schemaVersion")
    ? document
    : { schemaVersion: currentConfigSchemaVersion, ...document });
}

export function projectConfigIdentity(root: string, file: ConfigLayerFile): ProjectConfigIdentity {
  return {
    workspaceRoot: root,
    configPath: path.join(root, ".nexora", file.name),
    hash: createHash("sha256").update(file.snapshot.bytes).digest("hex"),
  };
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && own.every((key) => keys.includes(key));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseTrustDocument(snapshot: ConfigFileSnapshot | null): TrustDocument {
  if (snapshot === null) return { schemaVersion: 1, entries: [] };
  try {
    const value: unknown = parseJsonc(snapshot.text);
    if (!record(value) || !exactKeys(value, ["schemaVersion", "entries"]) || value["schemaVersion"] !== 1 ||
      !Array.isArray(value["entries"]) || value["entries"].length > maximumTrustEntries) throw configFileError();
    const entries: ProjectConfigIdentity[] = [];
    const roots = new Set<string>();
    for (const entry of value["entries"] as unknown[]) {
      if (!record(entry) || !exactKeys(entry, ["workspaceRoot", "configPath", "hash"])) throw configFileError();
      const root = entry["workspaceRoot"];
      const configPath = entry["configPath"];
      const hash = entry["hash"];
      if (typeof root !== "string" || root.length > 4096 || /[\u0000-\u001f]/u.test(root) || !path.isAbsolute(root) ||
        path.resolve(root) !== root || typeof configPath !== "string" || !configFileNames.some((name) => configPath === path.join(root, ".nexora", name)) ||
        typeof hash !== "string" || !/^[0-9a-f]{64}$/u.test(hash) || roots.has(root)) throw configFileError();
      roots.add(root);
      entries.push({ workspaceRoot: root, configPath, hash });
    }
    return { schemaVersion: 1, entries };
  } catch (error) {
    // An unsupported schema version is a version fact, not a malformed file:
    // keeping that code lets an operator tell "upgrade nexora" apart from
    // "fix the document". Every other failure stays a generic config error.
    if (error instanceof ConfigError && error.code === "CONFIG_SCHEMA_UNSUPPORTED") throw error;
    throw configFileError();
  }
}

function assertTrustUnlocked(home: string): void {
  const directory = path.join(home, ".nexora");
  if (optionalStat(directory) === null) return;
  assertConfigDirectory(directory, true);
  // Any lock entry, including a dangling symlink, means trust cannot be confirmed.
  if (optionalStat(path.join(directory, "trust.lock")) !== null) throw configFileError();
}

export function loadConfigFiles(options: ConfigFileOptions): LoadedConfigFiles {
  try {
    const home = configurationHome(options.homeDirectory);
    const workspace = canonicalWorkspace(options.workspaceRoot);
    assertTrustUnlocked(home);
    const userFile = readConfigLayer(home, true);
    const projectFile = workspace === home ? null : readConfigLayer(workspace, false);
    const trustDocument = parseTrustDocument(readConfigFile(home, "trust.json", true));
    assertTrustUnlocked(home);
    const user = userFile === null ? undefined : parseConfigLayer(userFile);
    const project = projectFile === null ? undefined : parseConfigLayer(projectFile);
    const projectIdentity = projectFile === null ? null : projectConfigIdentity(workspace, projectFile);
    const trusted = projectIdentity !== null && trustDocument.entries.some((entry) =>
      entry.workspaceRoot === projectIdentity.workspaceRoot && entry.configPath === projectIdentity.configPath &&
      entry.hash === projectIdentity.hash);
    return {
      ...(user === undefined ? {} : { user }),
      ...(project === undefined ? {} : { project }),
      projectIdentity,
      trust: projectIdentity === null ? "absent" : trusted ? "trusted" : "untrusted",
      ...(userFile === null && projectFile === null ? {} : {
        formats: {
          ...(userFile === null ? {} : { user: configFileFormat(userFile.name) }),
          ...(projectFile === null ? {} : { project: configFileFormat(projectFile.name) }),
        },
      }),
    };
  } catch (error) {
    // An unsupported schema version is a version fact, not a malformed file:
    // keeping that code lets an operator tell "upgrade nexora" apart from
    // "fix the document". Every other failure stays a generic config error.
    if (error instanceof ConfigError && error.code === "CONFIG_SCHEMA_UNSUPPORTED") throw error;
    throw configFileError();
  }
}
