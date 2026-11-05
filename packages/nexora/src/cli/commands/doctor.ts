import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statfsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { readCliConfiguration, configFailureMessage } from "../configuration.js";
import { defaultStateRoot, nodeVersionSatisfies, writeReport, type CommandIo } from "./shared.js";
import { buildDoctorBundle, collectBundleLogs, readBoundedJson, writeDoctorBundle } from "./doctor-bundle.js";
import { assertRegularFileIfExists, assertStateDirectory, projectionDatabasePath, threadsRootPath } from "../../adapters/persistence/state-directory.js";
import { SafeCredentialProvider } from "../../adapters/credentials/safe-credential-provider.js";
import { KeychainCredentialSource } from "../../adapters/credentials/keychain-credential-source.js";
import { defaultLogDirectory, parseLogLevel } from "../../adapters/logging/ndjson-file-logger.js";

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  readonly id: string;
  readonly status: DoctorStatus;
  readonly detail: string;
}

export interface DoctorOptions {
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly version?: string;
}

interface DoctorArgs {
  readonly ok: true;
  /** Explicit `--state-dir`, otherwise the resolved configuration wins. */
  readonly stateRoot: string | null;
  readonly workspaceRoot: string;
  readonly human: boolean;
  readonly bundlePath: string | null;
}

const maxThreadsInspected = 50;
const maxSegmentsInspected = 512;
const maxManifestBytes = 1_048_576;
const maxSegmentTailBytes = 65_536;
const minFreeBytes = 1_073_741_824;
const segmentPathPattern = /^journal-segments\/[A-Za-z0-9._-]{1,128}\.jsonl$/;

/**
 * Read-only diagnostics. Every check is deterministic, reports only paths,
 * counts and local metadata, and never resolves credentials, opens a database,
 * takes a lock or writes to the state directory.
 */
export async function runDoctorCommand(args: readonly string[], io: CommandIo, options: DoctorOptions = {}): Promise<number> {
  const parsed = parseDoctorArgs(args);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const environment = options.environment ?? process.env;
  const home = options.homeDirectory ?? homedir();
  const checks: DoctorCheck[] = [];

  const configuration = checkConfiguration(parsed, home, environment);
  const stateRoot = parsed.stateRoot ?? configuration.stateDir ?? defaultStateRoot();

  checks.push({
    id: "node",
    status: nodeVersionSatisfies(process.versions.node) ? "ok" : "fail",
    detail: `${process.version} (requires >=22.13.1)`,
  });
  checks.push({ id: "platform", status: "ok", detail: `${process.platform}/${process.arch}` });

  checks.push(checkStateDirectory(stateRoot));
  checks.push(checkThreads(stateRoot));
  checks.push(checkJournal(stateRoot));
  checks.push(checkLocks(stateRoot));
  checks.push(checkProjection(stateRoot));
  checks.push(checkDisk(stateRoot));
  checks.push(configuration.check);

  const credential = new SafeCredentialProvider({
    env: environment,
    fallback: new KeychainCredentialSource({ env: environment }),
  }).status("openai");
  checks.push({ id: "credential", status: credential.status === "available" ? "ok" : "warn", detail: credential.status });
  checks.push({ id: "credential-source", status: "ok", detail: credential.source });
  checks.push({ id: "keychain", status: "warn", detail: credential.keychain });

  checks.push(checkLogs(home, environment));
  checks.push(checkExecutable("search", "rg"));
  checks.push(checkExecutable("git", "git"));
  checks.push({
    id: "sandbox",
    status: "warn",
    detail: "unavailable; write tools require --allow-apply-patch and --accept-process-crash-durability",
  });

  const tuiRuntime = new URL("../../tui/app.js", import.meta.url);
  checks.push({
    id: "tui-runtime",
    status: existsSync(tuiRuntime) ? "ok" : "warn",
    detail: existsSync(tuiRuntime) ? "bundled" : "missing; 'nexora tui' will fail closed",
  });

  if (parsed.bundlePath !== null) {
    checks.push(writeBundle(parsed.bundlePath, checks, configuration.summary, options, home));
  }

  const ok = checks.every((check) => check.status !== "fail");
  if (parsed.human) {
    io.stdout.write(renderHuman(ok, checks));
  } else {
    writeReport(io, { type: "doctor", ok, checks });
  }
  return ok ? 0 : 1;
}

function parseDoctorArgs(args: readonly string[]): DoctorArgs | { readonly ok: false; readonly error: string } {
  let stateRoot: string | null = null;
  let workspaceRoot = process.cwd();
  let human = false;
  let bundlePath: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--state-dir" || arg === "--workspace" || arg === "--bundle") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: `${arg} requires a valid value` };
      if (arg === "--state-dir") stateRoot = value;
      else if (arg === "--workspace") workspaceRoot = value;
      else bundlePath = value;
    } else if (arg === "--human") {
      human = true;
    } else if (arg === "--json") {
      human = false;
    } else {
      return { ok: false, error: `Unknown option: ${arg}` };
    }
  }
  return {
    ok: true,
    stateRoot: stateRoot === null ? null : path.resolve(stateRoot),
    workspaceRoot: path.resolve(workspaceRoot),
    human,
    bundlePath: bundlePath === null ? null : path.resolve(bundlePath),
  };
}

function checkStateDirectory(stateRoot: string): DoctorCheck {
  if (!existsSync(stateRoot)) return { id: "state-dir", status: "warn", detail: "missing; created on first use" };
  try {
    const result = assertStateDirectory(stateRoot);
    const permissive = result.mode !== null && (result.mode & 0o077) !== 0;
    return {
      id: "state-dir",
      status: permissive ? "warn" : "ok",
      detail: permissive ? `mode ${result.mode?.toString(8) ?? "unknown"} allows group/other access` : "private",
    };
  } catch {
    return { id: "state-dir", status: "fail", detail: "state_directory_unsafe" };
  }
}

function checkThreads(stateRoot: string): DoctorCheck {
  if (!existsSync(stateRoot) || !existsSync(threadsRootPath(stateRoot))) {
    return { id: "storage", status: "warn", detail: "no Thread journal yet" };
  }
  try {
    return { id: "storage", status: "ok", detail: `${threadDirectories(stateRoot).length} thread(s)` };
  } catch {
    return { id: "storage", status: "fail", detail: "storage_unreadable" };
  }
}

function threadDirectories(stateRoot: string): string[] {
  try {
    return readdirSync(threadsRootPath(stateRoot), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .slice(0, maxThreadsInspected);
  } catch {
    return [];
  }
}

/**
 * Validates manifests and the last segment's tail without replaying records:
 * a full replay is the product's job, and diagnostics must stay bounded.
 */
function checkJournal(stateRoot: string): DoctorCheck {
  if (!existsSync(stateRoot)) return { id: "journal", status: "warn", detail: "no Thread journal yet" };
  let healthy = 0;
  let legacy = 0;
  let invalid = 0;
  for (const name of threadDirectories(stateRoot)) {
    const directory = path.join(threadsRootPath(stateRoot), name);
    const manifestFile = path.join(directory, "journal.manifest.json");
    const legacyFile = path.join(directory, "journal.jsonl");
    if (existsSync(manifestFile)) {
      if (manifestHealth(directory, manifestFile)) healthy += 1;
      else invalid += 1;
    } else if (existsSync(legacyFile)) {
      legacy += 1;
    } else {
      invalid += 1;
    }
  }
  const status: DoctorStatus = invalid > 0 ? "fail" : legacy > 0 ? "warn" : "ok";
  return { id: "journal", status, detail: `${healthy} healthy, ${legacy} legacy, ${invalid} invalid` };
}

function manifestHealth(directory: string, manifestFile: string): boolean {
  const manifest = readBoundedJson(manifestFile, maxManifestBytes);
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return false;
  const entry = manifest as Record<string, unknown>;
  if (entry["kind"] !== "nexora.threadJournal.manifest") return false;
  if (entry["schemaVersion"] !== 1 && entry["schemaVersion"] !== 2) return false;
  if (typeof entry["threadId"] !== "string" || entry["threadId"].length === 0) return false;
  const segments = entry["segments"];
  if (!Array.isArray(segments) || segments.length === 0 || segments.length > maxSegmentsInspected) return false;
  let lastSegment: string | null = null;
  for (const segment of segments) {
    if (segment === null || typeof segment !== "object") return false;
    const relativePath = (segment as Record<string, unknown>)["relativePath"];
    if (typeof relativePath !== "string" || !segmentPathPattern.test(relativePath)) return false;
    const absolute = path.join(directory, relativePath);
    if (!existsSync(absolute)) return false;
    lastSegment = absolute;
  }
  return lastSegment !== null && tailIsRecord(lastSegment);
}

/** The last complete line of a segment must be a JSON object. */
function tailIsRecord(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (size === 0) return false;
    const length = Math.min(size, maxSegmentTailBytes);
    const buffer = Buffer.allocUnsafe(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n").filter((line) => line.trim().length > 0);
    const tail = lines.at(-1);
    if (tail === undefined) return false;
    const parsed = JSON.parse(tail) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the read result is already decided */ }
    }
  }
}

function checkLocks(stateRoot: string): DoctorCheck {
  if (!existsSync(stateRoot)) return { id: "thread-lock", status: "ok", detail: "none" };
  let held = 0;
  for (const name of threadDirectories(stateRoot)) {
    if (existsSync(path.join(threadsRootPath(stateRoot), name, ".nexora-lock"))) held += 1;
  }
  // Read-only diagnostics cannot prove a writer is dead; a held lock is a warn.
  return { id: "thread-lock", status: held === 0 ? "ok" : "warn", detail: held === 0 ? "none" : `${held} held (owner unknown)` };
}

function checkProjection(stateRoot: string): DoctorCheck {
  if (!existsSync(stateRoot)) return { id: "projection", status: "warn", detail: "state directory missing" };
  try {
    const database = projectionDatabasePath(stateRoot);
    assertRegularFileIfExists(database, "Projection database");
    return { id: "projection", status: "warn", detail: existsSync(database)
      ? "present; not opened by read-only diagnostics" : "missing; rebuilt on first use" };
  } catch {
    return { id: "projection", status: "warn", detail: "projection_unavailable" };
  }
}

function checkDisk(stateRoot: string): DoctorCheck {
  if (!existsSync(stateRoot)) return { id: "disk", status: "warn", detail: "state directory missing" };
  try {
    const stats = statfsSync(stateRoot);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    return freeBytes < minFreeBytes
      ? { id: "disk", status: "warn", detail: `low free space (${Math.floor(freeBytes / 1_073_741_824)} GiB)` }
      : { id: "disk", status: "ok", detail: `free ${Math.floor(freeBytes / 1_073_741_824)} GiB` };
  } catch {
    return { id: "disk", status: "warn", detail: "disk_check_unavailable" };
  }
}

interface ConfigurationCheck {
  readonly check: DoctorCheck;
  readonly summary: Readonly<Record<string, unknown>> | null;
  readonly stateDir: string | null;
}

/** Reports layering and trust without echoing file contents or paths. */
function checkConfiguration(args: DoctorArgs, home: string, environment: Readonly<Record<string, string | undefined>>): ConfigurationCheck {
  try {
    const resolved = readCliConfiguration(["--workspace", args.workspaceRoot], "config", { homeDirectory: home, environment });
    const trust = resolved.files.trust;
    const layers = [...new Set(Object.values(resolved.origins).map((origin) => origin.layer))].sort();
    const status: DoctorStatus = trust === "untrusted" ? "warn" : "ok";
    return {
      check: {
        id: "config",
        status,
        detail: `provider=${resolved.config.provider}; trust=${trust}; user=${resolved.files.user ? "present" : "absent"}; project=${resolved.files.project ? "present" : "absent"}; layers=${layers.join(",")}`,
      },
      summary: {
        provider: resolved.config.provider,
        model: resolved.config.modelName,
        revision: resolved.revision,
        trust,
        layers,
      },
      stateDir: resolved.config.stateDir,
    };
  } catch (error) {
    return {
      check: { id: "config", status: "fail", detail: configFailureMessage(error) },
      summary: { error: configFailureMessage(error) },
      stateDir: null,
    };
  }
}

function checkLogs(home: string, environment: Readonly<Record<string, string | undefined>>): DoctorCheck {
  const level = parseLogLevel(environment.NEXORA_LOG_LEVEL);
  const directory = defaultLogDirectory(home);
  if (!existsSync(directory)) {
    return { id: "logs", status: "ok", detail: level === "off" ? "off" : "missing; enabled on next run" };
  }
  try {
    const files = readdirSync(directory).filter((name) => name.endsWith(".log")).length;
    return { id: "logs", status: "ok", detail: `level=${level}; files=${files}` };
  } catch {
    return { id: "logs", status: "warn", detail: "log_directory_unreadable" };
  }
}

/** PATH lookup only: diagnostics must not spawn the binary. */
function checkExecutable(id: string, name: string): DoctorCheck {
  if (findExecutable(name) !== null) return { id, status: "ok", detail: "found" };
  return { id, status: "warn", detail: "missing; no automatic download" };
}

function findExecutable(name: string): string | null {
  const entries = (process.env.PATH ?? "").split(path.delimiter).slice(0, 64);
  for (const entry of entries) {
    if (entry.length === 0) continue;
    const candidate = path.join(entry, name);
    try {
      const stats = statSync(candidate);
      if (!stats.isFile()) continue;
      if (process.platform !== "win32" && (stats.mode & 0o111) === 0) continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function writeBundle(
  bundlePath: string,
  checks: readonly DoctorCheck[],
  configuration: Readonly<Record<string, unknown>> | null,
  options: DoctorOptions,
  home: string,
): DoctorCheck {
  try {
    const logs = collectBundleLogs(home);
    const bundle = buildDoctorBundle({
      version: options.version ?? "unknown",
      checks,
      configuration,
      environment: { node: process.version, platform: process.platform, arch: process.arch },
      now: new Date(),
    }, logs);
    const written = writeDoctorBundle(bundlePath, bundle);
    return { id: "bundle", status: "ok", detail: `${written.bytes} bytes; logs=${logs.records.length}${logs.truncated ? " (truncated)" : ""}` };
  } catch {
    return { id: "bundle", status: "fail", detail: "doctor_bundle_unavailable" };
  }
}

function renderHuman(ok: boolean, checks: readonly DoctorCheck[]): string {
  const lines = [`nexora doctor: ${ok ? "ok" : "failed"}`];
  for (const check of checks) {
    lines.push(`${check.status.padEnd(4)} ${check.id.padEnd(18)} ${check.detail}`);
  }
  return `${lines.join("\n")}\n`;
}
