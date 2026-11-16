import { chmodSync, fstatSync, linkSync, mkdirSync, mkdtempSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfigFiles, maximumConfigFileBytes } from "../../../src/adapters/config/config-files.js";
import { ConfigError, parseConfigDocument } from "../../../src/application/config/schema.js";

vi.mock("../../../src/application/config/schema.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/application/config/schema.js")>();
  return { ...actual, parseConfigDocument: vi.fn(actual.parseConfigDocument) };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readSync: vi.fn(actual.readSync), fstatSync: vi.fn(actual.fstatSync) };
});

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readSync).mockReset();
  vi.mocked(fstatSync).mockReset();
  vi.mocked(parseConfigDocument).mockReset();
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
      user: patch, projectIdentity: null, trust: "absent", formats: { user: "jsonc" },
    });
    const alias = path.join(path.dirname(homeDirectory), "workspace-home-alias");
    symlinkSync(homeDirectory, alias, "dir");
    expect(loadConfigFiles({ homeDirectory, workspaceRoot: alias })).toEqual({
      user: patch, projectIdentity: null, trust: "absent", formats: { user: "jsonc" },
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
    config(options.workspaceRoot, '{"schemaVersion":4}');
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

function tomlConfig(root: string, content: string | Buffer, privateFile = false): string {
  mkdirSync(path.join(root, ".nexora"), { mode: privateFile ? 0o700 : 0o755, recursive: true });
  const file = path.join(root, ".nexora", "config.toml");
  writeFileSync(file, content, { mode: privateFile ? 0o600 : 0o644 });
  return file;
}

describe("TOML configuration files", () => {
  it("loads user and project config.toml without a schemaVersion and without rewriting files", () => {
    const options = fixture();
    const user = tomlConfig(options.homeDirectory, '# user\nmodelName = "user"\nstateDir = "user-state"\n', true);
    const project = tomlConfig(options.workspaceRoot, "[modelParameters]\ntemperature = 0.5\n");
    const before = [statSync(user), statSync(project)];
    const loaded = loadConfigFiles(options);
    expect(loaded.user).toEqual({ modelName: "user", stateDir: "user-state" });
    expect(loaded.project).toEqual({ modelParameters: { temperature: 0.5 } });
    expect(loaded.trust).toBe("untrusted");
    expect(loaded.formats).toEqual({ user: "toml", project: "toml" });
    const root = realpathSync(options.workspaceRoot);
    expect(loaded.projectIdentity).toMatchObject({ workspaceRoot: root, configPath: path.join(root, ".nexora", "config.toml") });
    expect(loaded.projectIdentity!.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect([statSync(user).mtimeMs, statSync(project).mtimeMs]).toEqual(before.map((stat) => stat.mtimeMs));
    expect(readdirSync(path.join(options.homeDirectory, ".nexora"))).toEqual(["config.toml"]);
  });

  it("mixes formats across layers", () => {
    const options = fixture();
    config(options.homeDirectory, '{"schemaVersion":1,"modelName":"user"}', true);
    tomlConfig(options.workspaceRoot, 'modelName = "project"\n');
    const loaded = loadConfigFiles(options);
    expect(loaded.user).toEqual({ modelName: "user" });
    expect(loaded.project).toEqual({ modelName: "project" });
    expect(loaded.formats).toEqual({ user: "jsonc", project: "toml" });
  });

  it("treats an explicit current schemaVersion like an injected one and applies version errors otherwise", () => {
    const options = fixture();
    tomlConfig(options.workspaceRoot, 'schemaVersion = 3\nmodelName = "project"\n');
    expect(loadConfigFiles(options).project).toEqual({ modelName: "project" });
    tomlConfig(options.workspaceRoot, 'schemaVersion = 99\nmodelName = "project"\n');
    try {
      loadConfigFiles(options);
      expect.fail("configuration should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("CONFIG_SCHEMA_UNSUPPORTED");
    }
    for (const version of ["0", '"3"', "-1", "true"]) {
      tomlConfig(options.workspaceRoot, `schemaVersion = ${version}\n`);
      expectSafeError(() => loadConfigFiles(options));
    }
  });

  it("migrates an explicit older version in memory, like JSONC", () => {
    const options = fixture();
    tomlConfig(options.workspaceRoot, 'schemaVersion = 1\nmodelName = "project"\n');
    expect(loadConfigFiles(options).project).toEqual({ modelName: "project" });
  });

  it("applies the same unknown-field and layer policy as JSONC", () => {
    const options = fixture();
    tomlConfig(options.workspaceRoot, "unknownField = true\n");
    expectSafeError(() => loadConfigFiles(options));
    tomlConfig(options.workspaceRoot, 'modelName = "x"\n[modelParameters]\ntemperature = "hot"\n');
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects a layer that has both config.jsonc and config.toml", () => {
    const options = fixture();
    config(options.workspaceRoot, '{"schemaVersion":1}');
    tomlConfig(options.workspaceRoot, 'modelName = "project"\n');
    expectSafeError(() => loadConfigFiles(options));
    rmSync(path.join(options.workspaceRoot, ".nexora"), { recursive: true });
    config(options.homeDirectory, '{"schemaVersion":1}', true);
    tomlConfig(options.homeDirectory, 'modelName = "user"\n', true);
    expectSafeError(() => loadConfigFiles(options));
    // HOME used as the workspace still has one user layer, so the conflict applies there too.
    expectSafeError(() => loadConfigFiles({ ...options, workspaceRoot: options.homeDirectory }));
  });

  it("does not search ancestors for config.toml", () => {
    const options = fixture();
    tomlConfig(path.dirname(options.workspaceRoot), 'modelName = "ancestor"\n');
    expect(loadConfigFiles(options)).toEqual({ projectIdentity: null, trust: "absent" });
  });

  it.each([
    "a = ",
    'a = 1\na = 2\n',
    "[a]\n[a]\n",
    "__proto__ = 1\n",
    'modelName = "x" trailing-secret-content',
    '"modelName = unterminated-secret-content',
    "[[modelParameters]]\n",
  ])("fails closed with a sanitized error for invalid TOML %j", (text) => {
    const options = fixture();
    tomlConfig(options.workspaceRoot, text);
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects a TOML root that is not a table by construction and oversized or non-UTF8 files", () => {
    const options = fixture();
    tomlConfig(options.workspaceRoot, Buffer.from([0x61, 0x20, 0x3d, 0x20, 0x22, 0xc0, 0xaf, 0x22]));
    expectSafeError(() => loadConfigFiles(options));
    tomlConfig(options.workspaceRoot, Buffer.alloc(maximumConfigFileBytes + 1, 0x20));
    expectSafeError(() => loadConfigFiles(options));
    tomlConfig(options.workspaceRoot, `# ${"x".repeat(maximumConfigFileBytes)}\n`);
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects symlinked, multiply-linked and non-regular config.toml files", () => {
    const options = fixture();
    const external = tomlConfig(options.homeDirectory, 'modelName = "user"\n', true);
    mkdirSync(path.join(options.workspaceRoot, ".nexora"), { mode: 0o755 });
    const project = path.join(options.workspaceRoot, ".nexora", "config.toml");
    symlinkSync(external, project);
    expectSafeError(() => loadConfigFiles(options));
    rmSync(project);
    writeFileSync(project, 'modelName = "project"\n', { mode: 0o644 });
    linkSync(project, path.join(options.workspaceRoot, "other"));
    expectSafeError(() => loadConfigFiles(options));
    rmSync(path.join(options.workspaceRoot, "other"));
    rmSync(project);
    mkdirSync(project);
    expectSafeError(() => loadConfigFiles(options));
    rmSync(project, { recursive: true });
    rmSync(path.join(options.workspaceRoot, ".nexora"), { recursive: true });
    symlinkSync(path.dirname(external), path.join(options.workspaceRoot, ".nexora"), "dir");
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects a dangling config.toml symlink without following it", () => {
    const options = fixture();
    mkdirSync(path.join(options.workspaceRoot, ".nexora"), { mode: 0o755 });
    symlinkSync(path.join(options.workspaceRoot, "missing"), path.join(options.workspaceRoot, ".nexora", "config.toml"));
    expectSafeError(() => loadConfigFiles(options));
  });

  it.skipIf(process.platform === "win32")("requires private permissions for the user config.toml and rejects world-writable project files", () => {
    const options = fixture();
    const user = tomlConfig(options.homeDirectory, 'modelName = "user"\n', true);
    chmodSync(user, 0o644);
    expectSafeError(() => loadConfigFiles(options));
    chmodSync(user, 0o600);
    expect(loadConfigFiles(options).user).toEqual({ modelName: "user" });
    chmodSync(path.dirname(user), 0o755);
    expectSafeError(() => loadConfigFiles(options));
    chmodSync(path.dirname(user), 0o700);
    const project = tomlConfig(options.workspaceRoot, 'modelName = "project"\n');
    chmodSync(project, 0o666);
    expectSafeError(() => loadConfigFiles(options));
  });

  it("rejects path replacement while config.toml is being read", async () => {
    const options = fixture();
    const project = tomlConfig(options.workspaceRoot, 'modelName = "project"\n');
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    let replaced = false;
    vi.mocked(readSync).mockImplementation(((...args: Parameters<typeof readSync>) => {
      const result = actual.readSync(...args);
      if (!replaced) {
        replaced = true;
        renameSync(project, `${project}.old`);
        writeFileSync(project, 'modelName = "project"\n', { mode: 0o644 });
      }
      return result;
    }) as typeof readSync);
    expectSafeError(() => loadConfigFiles(options));
  });
});

describe("error code boundary of loadConfigFiles", () => {
  // CONFIG_UNSUPPORTED_KEY is defined by the schema layer on another branch,
  // so the test fabricates the error instead of importing the code.
  function failWith(code: string, layer: "user" | "project"): ReturnType<typeof fixture> {
    const options = fixture();
    if (layer === "user") config(options.homeDirectory, '{"schemaVersion":3}', true);
    else config(options.workspaceRoot, '{"schemaVersion":3}');
    vi.mocked(parseConfigDocument).mockImplementation((() => { throw new ConfigError(code as never); }) as typeof parseConfigDocument);
    return options;
  }

  it.each(["user", "project"] as const)("rethrows CONFIG_UNSUPPORTED_KEY from the %s layer unchanged", (layer) => {
    const options = failWith("CONFIG_UNSUPPORTED_KEY", layer);
    try {
      loadConfigFiles(options);
      expect.fail("configuration should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).code).toBe("CONFIG_UNSUPPORTED_KEY");
    }
  });

  it.each(["CONFIG_SCHEMA_UNSUPPORTED"])("still rethrows %s unchanged", (code) => {
    const options = failWith(code, "user");
    expect(() => loadConfigFiles(options)).toThrow(expect.objectContaining({ code }));
  });

  it.each(["CONFIG_POLICY_VIOLATION", "CONFIG_JSONC_INVALID", "CONFIG_INVALID", "CONFIG_SOMETHING_ELSE"])(
    "still collapses %s into the generic configuration error", (code) => {
      const options = failWith(code, "user");
      expectSafeError(() => loadConfigFiles(options));
    });

  it("collapses non-ConfigError failures", () => {
    const options = fixture();
    config(options.homeDirectory, '{"schemaVersion":3}', true);
    vi.mocked(parseConfigDocument).mockImplementation((() => { throw Object.assign(new Error("secret"), { code: "CONFIG_UNSUPPORTED_KEY" }); }) as typeof parseConfigDocument);
    expectSafeError(() => loadConfigFiles(options));
  });
});
