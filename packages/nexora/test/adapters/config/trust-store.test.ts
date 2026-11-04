import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfigFiles } from "../../../src/adapters/config/config-files.js";
import { revokeProjectConfig, trustProjectConfig } from "../../../src/adapters/config/trust-store.js";
import { ConfigError } from "../../../src/application/config/schema.js";
import * as durabilitySync from "../../../src/adapters/persistence/durability-sync.js";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): { homeDirectory: string; workspaceRoot: string; project: string; trust: string } {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-trust-store-"));
  roots.push(root);
  const homeDirectory = path.join(root, "home");
  const workspaceRoot = path.join(root, "workspace");
  mkdirSync(homeDirectory, { mode: 0o700 });
  mkdirSync(path.join(workspaceRoot, ".nexora"), { recursive: true, mode: 0o755 });
  const project = path.join(workspaceRoot, ".nexora", "config.jsonc");
  writeFileSync(project, '{"schemaVersion":1,"modelName":"project"}', { mode: 0o644 });
  return { homeDirectory, workspaceRoot, project, trust: path.join(homeDirectory, ".nexora", "trust.json") };
}

function trust(options: ReturnType<typeof fixture>): void {
  const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
  trustProjectConfig({ ...options, expectedHash });
}

function writeTrust(options: ReturnType<typeof fixture>, text: string): void {
  mkdirSync(path.dirname(options.trust), { mode: 0o700, recursive: true });
  writeFileSync(options.trust, text, { mode: 0o600 });
}

describe("content-bound project trust", () => {
  it("trusts only realpath root/path/raw bytes and persists no configuration content", () => {
    const options = fixture();
    const identity = loadConfigFiles(options).projectIdentity!;
    expect(trustProjectConfig({ ...options, expectedHash: identity.hash })).toEqual(identity);
    expect(loadConfigFiles(options).trust).toBe("trusted");
    expect(JSON.parse(readFileSync(options.trust, "utf8"))).toEqual({ schemaVersion: 1, entries: [identity] });
    expect(readFileSync(options.trust, "utf8")).not.toContain('"modelName"');
    expect(readdirSync(path.dirname(options.trust))).toEqual(["trust.json"]);
    if (process.platform !== "win32") {
      expect(statSync(options.trust).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(options.trust)).mode & 0o777).toBe(0o700);
    }
  });

  it("requires a matching hash and a present valid project config before writing", () => {
    const options = fixture();
    expect(() => trustProjectConfig({ ...options, expectedHash: "0".repeat(64) })).toThrow(ConfigError);
    expect(existsSync(path.dirname(options.trust))).toBe(false);
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    writeFileSync(options.project, '{"schemaVersion":2}');
    expect(() => trustProjectConfig({ ...options, expectedHash })).toThrow(ConfigError);
    rmSync(options.project);
    expect(() => trustProjectConfig({ ...options, expectedHash })).toThrow(ConfigError);
  });

  it("rejects registering the user configuration as project trust, including workspace aliases", () => {
    const options = fixture();
    const directory = path.join(options.homeDirectory, ".nexora");
    mkdirSync(directory, { mode: 0o700 });
    const user = path.join(directory, "config.jsonc");
    writeFileSync(user, '{"schemaVersion":1,"stateDir":"user-state"}', { mode: 0o600 });
    const expectedHash = createHash("sha256").update(readFileSync(user)).digest("hex");
    const alias = path.join(path.dirname(options.homeDirectory), "home-workspace-alias");
    symlinkSync(options.homeDirectory, alias, "dir");
    for (const workspaceRoot of [options.homeDirectory, alias]) {
      expect(() => trustProjectConfig({ homeDirectory: options.homeDirectory, workspaceRoot, expectedHash })).toThrow(ConfigError);
      expect(readdirSync(directory)).toEqual(["config.jsonc"]);
      expect(loadConfigFiles({ homeDirectory: options.homeDirectory, workspaceRoot })).toEqual({
        user: { stateDir: "user-state" }, projectIdentity: null, trust: "absent",
      });
    }
  });

  it("allows revoking legacy trust for the user configuration without changing that configuration", () => {
    const options = fixture();
    const directory = path.join(options.homeDirectory, ".nexora");
    mkdirSync(directory, { mode: 0o700 });
    const user = path.join(directory, "config.jsonc");
    writeFileSync(user, '{"schemaVersion":1,"stateDir":"user-state"}', { mode: 0o600 });
    const workspaceRoot = realpathSync(options.homeDirectory);
    const identity = {
      workspaceRoot, configPath: path.join(workspaceRoot, ".nexora", "config.jsonc"),
      hash: createHash("sha256").update(readFileSync(user)).digest("hex"),
    };
    writeTrust(options, JSON.stringify({ schemaVersion: 1, entries: [identity] }));
    const originalTrust = readFileSync(options.trust);
    const originalUser = readFileSync(user);
    expect(loadConfigFiles({ homeDirectory: options.homeDirectory, workspaceRoot }).trust).toBe("absent");
    revokeProjectConfig({ homeDirectory: options.homeDirectory, workspaceRoot });
    expect(JSON.parse(readFileSync(options.trust, "utf8"))).toEqual({ schemaVersion: 1, entries: [] });
    expect(readFileSync(`${options.trust}.bak`)).toEqual(originalTrust);
    expect(readFileSync(user)).toEqual(originalUser);
  });

  it("invalidates trust for even a whitespace-only edit and retrust keeps a durable backup", () => {
    const options = fixture();
    trust(options);
    const old = readFileSync(options.trust);
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"project"}\n');
    expect(loadConfigFiles(options).trust).toBe("untrusted");
    trust(options);
    expect(loadConfigFiles(options).trust).toBe("trusted");
    expect(readFileSync(`${options.trust}.bak`)).toEqual(old);
    expect(JSON.parse(readFileSync(options.trust, "utf8")).entries).toHaveLength(1);
  });

  it("trusts aliases as one canonical root but not a different workspace with identical contents", () => {
    const options = fixture();
    const alias = path.join(path.dirname(options.workspaceRoot), "alias");
    symlinkSync(options.workspaceRoot, alias, "dir");
    const aliased = { ...options, workspaceRoot: alias };
    trust(aliased);
    expect(loadConfigFiles(options).trust).toBe("trusted");
    expect(JSON.parse(readFileSync(options.trust, "utf8")).entries[0].workspaceRoot).toBe(realpathSync(options.workspaceRoot));
    const other = path.join(path.dirname(options.workspaceRoot), "other");
    mkdirSync(path.join(other, ".nexora"), { mode: 0o755, recursive: true });
    writeFileSync(path.join(other, ".nexora", "config.jsonc"), readFileSync(options.project), { mode: 0o644 });
    expect(loadConfigFiles({ ...options, workspaceRoot: other }).trust).toBe("untrusted");
  });

  it("revokes without requiring project config contents and backs up prior trust", () => {
    const options = fixture();
    trust(options);
    const old = readFileSync(options.trust);
    rmSync(options.project);
    revokeProjectConfig(options);
    expect(JSON.parse(readFileSync(options.trust, "utf8"))).toEqual({ schemaVersion: 1, entries: [] });
    expect(readFileSync(`${options.trust}.bak`)).toEqual(old);
    expect(loadConfigFiles(options).trust).toBe("absent");
  });

  it("does not create storage on revoke when no trust directory exists", () => {
    const options = fixture();
    revokeProjectConfig(options);
    expect(readdirSync(options.homeDirectory)).toEqual([]);
  });

  it.each([
    '{"schemaVersion":2,"entries":[]}',
    '{"schemaVersion":1,"entries":[],"apiKey":"secret"}',
    '{"schemaVersion":1,"entries":[],"entries":[]}',
    '{"schemaVersion":1,"entries":[{"workspaceRoot":"relative","configPath":"relative/.nexora/config.jsonc","hash":"' + "0".repeat(64) + '"}]}',
    '{"schemaVersion":1,"entries":[{"workspaceRoot":"/workspace","configPath":"/wrong/config.jsonc","hash":"' + "0".repeat(64) + '"}]}',
  ])("fails closed on invalid trust metadata %s", (text) => {
    const options = fixture();
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    writeTrust(options, text);
    expect(() => loadConfigFiles(options)).toThrow(ConfigError);
    const old = readFileSync(options.trust);
    expect(() => trustProjectConfig({ ...options, expectedHash })).toThrow(ConfigError);
    expect(readFileSync(options.trust)).toEqual(old);
  });

  it("rejects duplicate roots and more than 1024 entries", () => {
    const options = fixture();
    const identity = loadConfigFiles(options).projectIdentity!;
    writeTrust(options, JSON.stringify({ schemaVersion: 1, entries: [identity, identity] }));
    expect(() => loadConfigFiles(options)).toThrow(ConfigError);
    writeTrust(options, JSON.stringify({ schemaVersion: 1, entries: Array.from({ length: 1025 }, (_, index) => ({ workspaceRoot: `/w${index}`, configPath: `/w${index}/.nexora/config.jsonc`, hash: "0".repeat(64) })) }));
    expect(() => loadConfigFiles(options)).toThrow(ConfigError);
  });

  it.runIf(process.platform !== "win32")("rejects non-private trust without rewriting permissions", () => {
    const options = fixture();
    trust(options);
    chmodSync(options.trust, 0o644);
    expect(() => loadConfigFiles(options)).toThrow(ConfigError);
    expect(statSync(options.trust).mode & 0o777).toBe(0o644);
  });

  it("does not follow trust file symlinks or overwrite symlink backups", () => {
    const options = fixture();
    trust(options);
    renameSync(options.trust, `${options.trust}.real`);
    symlinkSync(`${options.trust}.real`, options.trust);
    expect(() => loadConfigFiles(options)).toThrow(ConfigError);
    rmSync(options.trust);
    renameSync(`${options.trust}.real`, options.trust);
    symlinkSync(options.project, `${options.trust}.bak`);
    const old = readFileSync(options.trust);
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed"}');
    expect(() => trust(options)).toThrow(ConfigError);
    expect(readFileSync(options.trust)).toEqual(old);
  });

  it("refuses existing locks without stale takeover or removing their evidence", () => {
    const options = fixture();
    trust(options);
    const lock = path.join(path.dirname(options.trust), "trust.lock");
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(path.join(lock, "evidence"), "existing writer", { mode: 0o600 });
    expect(() => trust(options)).toThrow(ConfigError);
    expect(readFileSync(path.join(lock, "evidence"), "utf8")).toBe("existing writer");
    expect(() => loadConfigFiles(options)).toThrow(ConfigError);
  });

  it.each(["file-sync", "rename", "directory-sync"])("keeps old trust when %s fails before publishing", (failure) => {
    const options = fixture();
    trust(options);
    const old = readFileSync(options.trust);
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed"}');
    const fail = (): never => { throw new Error("sensitive outside diagnostic"); };
    const durability = failure === "file-sync" ? { syncFile: fail } : failure === "rename" ? { rename: fail } : { syncDirectory: fail };
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability })).toThrow("Configuration is invalid.");
    expect(readFileSync(options.trust)).toEqual(old);
    expect(existsSync(path.join(path.dirname(options.trust), "trust.lock"))).toBe(false);
    expect(readdirSync(path.dirname(options.trust)).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("restores old trust if parent sync fails after publishing", () => {
    const options = fixture();
    trust(options);
    const old = readFileSync(options.trust);
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed"}');
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    let syncs = 0;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability: { syncDirectory: () => {
      syncs += 1;
      if (syncs === 2) throw new Error("parent sync failed");
    } } })).toThrow(ConfigError);
    expect(readFileSync(options.trust)).toEqual(old);
    expect(readFileSync(`${options.trust}.bak`)).toEqual(old);
    expect(readdirSync(path.dirname(options.trust)).sort()).toEqual(["trust.json", "trust.json.bak"]);
  });

  it("restores old trust when rename completes before reporting failure", () => {
    const options = fixture();
    trust(options);
    const old = readFileSync(options.trust);
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed"}');
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability: { rename: (from, to) => {
      renameSync(from, to);
      if (path.basename(to) === "trust.json") throw new Error("rename completed before helper failed");
    } } })).toThrow(ConfigError);
    expect(readFileSync(options.trust)).toEqual(old);
    expect(readFileSync(`${options.trust}.bak`)).toEqual(old);
    expect(readdirSync(path.dirname(options.trust)).sort()).toEqual(["trust.json", "trust.json.bak"]);
  });

  it("removes a first trust publication if final parent sync fails", () => {
    const options = fixture();
    mkdirSync(path.dirname(options.trust), { mode: 0o700 });
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability: { syncDirectory: () => {
      throw new Error("parent sync failed");
    } } })).toThrow(ConfigError);
    expect(existsSync(options.trust)).toBe(false);
    expect(readdirSync(path.dirname(options.trust))).toEqual([]);
  });

  it("confirms absence and releases the lock when first-trust rename fails before publication", () => {
    const options = fixture();
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability: { rename: () => {
      throw new Error("rename failed before publication");
    } } })).toThrow(ConfigError);
    expect(existsSync(options.trust)).toBe(false);
    expect(readdirSync(path.dirname(options.trust))).toEqual([]);
    expect(loadConfigFiles(options).trust).toBe("untrusted");
  });

  it("preserves the lock and durable recovery evidence when rollback cannot be confirmed", () => {
    const options = fixture();
    trust(options);
    const old = readFileSync(options.trust);
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed"}');
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    const rename = durabilitySync.renameStrict;
    vi.spyOn(durabilitySync, "renameStrict").mockImplementation((from, to, hooks) => {
      if (hooks === undefined) throw new Error("rollback filesystem failure with sensitive diagnostic");
      rename(from, to, hooks);
    });
    let syncs = 0;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability: { syncDirectory: () => {
      syncs += 1;
      if (syncs === 2) throw new Error("publication parent sync failure");
    } } })).toThrow("Configuration is invalid.");
    const directory = path.dirname(options.trust);
    expect(existsSync(path.join(directory, "trust.lock"))).toBe(true);
    expect(readFileSync(`${options.trust}.bak`)).toEqual(old);
    const evidence = readdirSync(directory).filter((name) => name.endsWith(".tmp"));
    expect(evidence).toHaveLength(1);
    expect(readFileSync(path.join(directory, evidence[0]!))).toEqual(old);
    expect(readFileSync(options.trust)).not.toEqual(old);
    expect(() => loadConfigFiles(options)).toThrow(ConfigError);
    expect(() => revokeProjectConfig(options)).toThrow(ConfigError);
    expect(existsSync(path.join(directory, "trust.lock"))).toBe(true);
    expect(readFileSync(path.join(directory, evidence[0]!))).toEqual(old);
  });

  it("rejects dangling trust-lock symlinks without following or removing them", () => {
    const options = fixture();
    trust(options);
    const lock = path.join(path.dirname(options.trust), "trust.lock");
    symlinkSync(path.join(options.homeDirectory, "missing-target"), lock, "dir");
    expect(() => loadConfigFiles(options)).toThrow(ConfigError);
    expect(() => revokeProjectConfig(options)).toThrow(ConfigError);
    expect(readdirSync(path.dirname(options.trust))).toContain("trust.lock");
  });

  it("rechecks the expected hash after durability hooks and before publishing", () => {
    const options = fixture();
    trust(options);
    const old = readFileSync(options.trust);
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed"}');
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability: { syncFile: () => {
      writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed-again"}');
    } } })).toThrow(ConfigError);
    expect(readFileSync(options.trust)).toEqual(old);
  });

  it("rejects a replaced temporary inode without deleting its replacement", () => {
    const options = fixture();
    trust(options);
    const old = readFileSync(options.trust);
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed"}');
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    let replacedPath: string | undefined;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability: { syncFile: (file) => {
      replacedPath = file;
      renameSync(file, `${file}.original`);
      writeFileSync(file, "replacement-marker", { mode: 0o600 });
    } } })).toThrow(ConfigError);
    expect(readFileSync(options.trust)).toEqual(old);
    expect(readFileSync(replacedPath!, "utf8")).toBe("replacement-marker");
    expect(existsSync(path.join(path.dirname(options.trust), "trust.lock"))).toBe(false);
  });

  it("fails without following a replaced private directory", () => {
    const options = fixture();
    trust(options);
    const privateDirectory = path.dirname(options.trust);
    const displaced = `${privateDirectory}.old`;
    const outside = path.join(options.homeDirectory, "outside");
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(path.join(outside, "trust.json"), "outside-marker", { mode: 0o600 });
    writeFileSync(options.project, '{"schemaVersion":1,"modelName":"changed"}');
    const expectedHash = loadConfigFiles(options).projectIdentity!.hash;
    let replaced = false;
    expect(() => trustProjectConfig({ ...options, expectedHash, durability: { syncFile: () => {
      if (replaced) return;
      replaced = true;
      renameSync(privateDirectory, displaced);
      symlinkSync(outside, privateDirectory, "dir");
    } } })).toThrow(ConfigError);
    expect(readFileSync(path.join(outside, "trust.json"), "utf8")).toBe("outside-marker");
    expect(existsSync(path.join(displaced, "trust.lock"))).toBe(true);
  });
});
