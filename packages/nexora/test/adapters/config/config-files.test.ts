import { chmodSync, fstatSync, linkSync, mkdirSync, mkdtempSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfigFiles, maximumConfigFileBytes } from "../../../src/adapters/config/config-files.js";
import { ConfigError } from "../../../src/application/config/schema.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readSync: vi.fn(actual.readSync), fstatSync: vi.fn(actual.fstatSync) };
});

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readSync).mockReset();
  vi.mocked(fstatSync).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): { homeDirectory: string; workspaceRoot: string } {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-config-files-"));
  roots.push(root);
  const homeDirectory = path.join(root, "home");
  const workspaceRoot = path.join(root, "workspace");
  mkdirSync(homeDirectory, { mode: 0o700 });
  mkdirSync(workspaceRoot, { mode: 0o700 });
  return { homeDirectory, workspaceRoot };
}

function config(root: string, content: string | Buffer, privateFile = false): string {
  mkdirSync(path.join(root, ".nexora"), { mode: privateFile ? 0o700 : 0o755, recursive: true });
  const file = path.join(root, ".nexora", "config.jsonc");
  writeFileSync(file, content, { mode: privateFile ? 0o600 : 0o644 });
  return file;
}

function expectSafeError(action: () => unknown): void {
  try {
    action();
    expect.fail("Expected safe configuration failure");
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toBe("Configuration is invalid.");
    expect((error as Error).cause).toBeUndefined();
  }
}

describe("read-only layered configuration files", () => {
  it("does not create anything for absent files or search ancestors", () => {
    const options = fixture();
    config(path.dirname(options.workspaceRoot), '{"schemaVersion":1,"modelName":"ancestor"}');
    expect(loadConfigFiles(options)).toEqual({ projectIdentity: null, trust: "absent" });
    expect(readdirSync(options.homeDirectory)).toEqual([]);
    expect(readdirSync(options.workspaceRoot)).toEqual([]);
  });

  it("loads user and project JSONC without rewriting files or creating trust", () => {
    const options = fixture();
    const user = config(options.homeDirectory, '{// user\n"schemaVersion":1,"modelName":"user",}', true);
    const project = config(options.workspaceRoot, '{"schemaVersion":1,"modelParameters":{"temperature":0.5}}');
    const before = [statSync(user), statSync(project)];
    const loaded = loadConfigFiles(options);
    expect(loaded.user).toEqual({ modelName: "user" });
    expect(loaded.project).toEqual({ modelParameters: { temperature: 0.5 } });
    expect(loaded.trust).toBe("untrusted");
    expect(loaded.projectIdentity).toMatchObject({ workspaceRoot: realpathSync(options.workspaceRoot), configPath: path.join(realpathSync(options.workspaceRoot), ".nexora", "config.jsonc") });
    expect(loaded.projectIdentity!.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect([statSync(user).mtimeMs, statSync(project).mtimeMs]).toEqual(before.map((stat) => stat.mtimeMs));
    expect(readdirSync(path.join(options.homeDirectory, ".nexora"))).toEqual(["config.jsonc"]);
  });

  it.each([false, true])("keeps HOME workspace configuration exclusively in the user layer (stateDir: %s)", (hasStateDir) => {
    const { homeDirectory } = fixture();
    const patch = { modelName: "user", ...(hasStateDir ? { stateDir: path.join(homeDirectory, "state") } : {}) };
    const file = config(homeDirectory, JSON.stringify({ schemaVersion: 1, ...patch }), true);
    const before = statSync(file).mtimeMs;
    expect(loadConfigFiles({ homeDirectory, workspaceRoot: homeDirectory })).toEqual({
      user: patch, projectIdentity: null, trust: "absent",
    });
    const alias = path.join(path.dirname(homeDirectory), "workspace-home-alias");
    symlinkSync(homeDirectory, alias, "dir");
    expect(loadConfigFiles({ homeDirectory, workspaceRoot: alias })).toEqual({
      user: patch, projectIdentity: null, trust: "absent",
    });
    expect(statSync(file).mtimeMs).toBe(before);
    expect(readdirSync(path.dirname(file))).toEqual(["config.jsonc"]);
  });

  it("still rejects a trust lock when HOME is the workspace", () => {
    const { homeDirectory } = fixture();
    config(homeDirectory, '{"schemaVersion":1}', true);
    mkdirSync(path.join(homeDirectory, ".nexora", "trust.lock"), { mode: 0o700 });
    expectSafeError(() => loadConfigFiles({ homeDirectory, workspaceRoot: homeDirectory }));
    expect(readdirSync(path.join(homeDirectory, ".nexora")).sort()).toEqual(["config.jsonc", "trust.lock"]);
  });

  it.each([
    '{"modelName":"missing-version"}',
    '{"schemaVersion":1,"apiKey":"secret-content"}',
    '{"schemaVersion":1,"modelName":"a","modelName":"secret-content"}',
    '{"schemaVersion":1,"modelParameters":{"temperature":0.2,"temperature":0.3}}',
    '{"schemaVersion":1,"__proto__":{"secret-content":true}}',
    '{"schemaVersion":1} trailing-secret-content',
  ])("fails closed with a sanitized error for invalid project content %s", (text) => {
    const options = fixture();
    config(options.workspaceRoot, text);
    expectSafeError(() => loadConfigFiles(options));
  });

  it("reports an unsupported schema version with a fixed code and no version echo", () => {
    const options = fixture();
    config(options.workspaceRoot, '{"schemaVersion":5}');
    try {
      loadConfigFiles(options);
      expect.fail("configuration should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("CONFIG_SCHEMA_UNSUPPORTED");
      expect((error as Error).message).toBe("Configuration schemaVersion is not supported.");
    }
    config(options.workspaceRoot, '{"schemaVersion":0}');
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects non-UTF8 bytes and oversized files before parsing", () => {
    const options = fixture();
    config(options.workspaceRoot, Buffer.from([0x7b, 0x22, 0xc0, 0xaf, 0x22, 0x7d]));
    expectSafeError(() => loadConfigFiles(options));
    config(options.workspaceRoot, Buffer.alloc(maximumConfigFileBytes + 1, 0x20));
    expectSafeError(() => loadConfigFiles(options));
  });

  it.runIf(process.platform !== "win32")("rejects user file/directory non-private permissions but permits project 0644", () => {
    const options = fixture();
    const user = config(options.homeDirectory, '{"schemaVersion":1}', true);
    config(options.workspaceRoot, '{"schemaVersion":1}');
    expect(loadConfigFiles(options).trust).toBe("untrusted");
    chmodSync(user, 0o644);
    expectSafeError(() => loadConfigFiles(options));
    chmodSync(user, 0o600);
    chmodSync(path.dirname(user), 0o755);
    expectSafeError(() => loadConfigFiles(options));
  });

  it.runIf(process.platform !== "win32")("rejects world-writable project files and directories", () => {
    const options = fixture();
    const project = config(options.workspaceRoot, '{"schemaVersion":1}');
    chmodSync(project, 0o666);
    expectSafeError(() => loadConfigFiles(options));
    chmodSync(project, 0o644);
    chmodSync(path.dirname(project), 0o777);
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects symlink files and symlink config directories", () => {
    const options = fixture();
    const external = config(options.homeDirectory, '{"schemaVersion":1}', true);
    mkdirSync(path.join(options.workspaceRoot, ".nexora"), { mode: 0o755 });
    symlinkSync(external, path.join(options.workspaceRoot, ".nexora", "config.jsonc"));
    expectSafeError(() => loadConfigFiles(options));
    rmSync(path.join(options.workspaceRoot, ".nexora"), { recursive: true });
    symlinkSync(path.dirname(external), path.join(options.workspaceRoot, ".nexora"), "dir");
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects multiply-linked files and non-regular files", () => {
    const options = fixture();
    const project = config(options.workspaceRoot, '{"schemaVersion":1}');
    linkSync(project, path.join(options.workspaceRoot, "other"));
    expectSafeError(() => loadConfigFiles(options));
    rmSync(project);
    mkdirSync(project);
    expectSafeError(() => loadConfigFiles(options));
  });

  it("normalizes workspace aliases but rejects user home aliases", () => {
    const options = fixture();
    config(options.workspaceRoot, '{"schemaVersion":1}');
    const alias = path.join(path.dirname(options.workspaceRoot), "alias");
    symlinkSync(options.workspaceRoot, alias, "dir");
    expect(loadConfigFiles({ ...options, workspaceRoot: alias }).projectIdentity).toEqual(loadConfigFiles(options).projectIdentity);
    const homeAlias = path.join(path.dirname(options.homeDirectory), "home-alias");
    symlinkSync(options.homeDirectory, homeAlias, "dir");
    expectSafeError(() => loadConfigFiles({ ...options, homeDirectory: homeAlias }));
  });

  it("rejects path replacement while its original descriptor is being read", async () => {
    const options = fixture();
    const project = config(options.workspaceRoot, '{"schemaVersion":1}');
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    let replaced = false;
    vi.mocked(readSync).mockImplementation(((...args: Parameters<typeof readSync>) => {
      const result = actual.readSync(...args);
      if (!replaced) {
        replaced = true;
        renameSync(project, `${project}.old`);
        writeFileSync(project, '{"schemaVersion":1}', { mode: 0o644 });
      }
      return result;
    }) as typeof readSync);
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects descriptor metadata changes after reading", async () => {
    const options = fixture();
    config(options.workspaceRoot, '{"schemaVersion":1}');
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    let checks = 0;
    vi.mocked(fstatSync).mockImplementation(((fd: number) => {
      const stat = actual.fstatSync(fd);
      checks += 1;
      return checks === 2 ? Object.assign(stat, { mtimeMs: stat.mtimeMs + 1 }) : stat;
    }) as typeof fstatSync);
    expectSafeError(() => loadConfigFiles(options));
  });
});
