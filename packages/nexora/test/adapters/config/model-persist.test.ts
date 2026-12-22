import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { persistUserModelSelection } from "../../../src/adapters/config/model-persist.js";
import { parseJsonc } from "../../../src/adapters/config/jsonc.js";
import { parseToml } from "../../../src/adapters/config/toml.js";
import {
  modelPersistErrorCodes,
  spliceModelSelectionIntoJsonc,
  spliceModelSelectionIntoToml,
} from "../../../src/application/config/model-selection.js";
import { parseConfigDocument } from "../../../src/application/config/schema.js";
import { readCliConfiguration } from "../../../src/cli/configuration.js";

const roots: string[] = [];
const posixIt = it.runIf(process.platform !== "win32");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  readonly homeDirectory: string;
  readonly workspaceRoot: string;
  readonly configDirectory: string;
  readonly configPath: string;
}

function fixture(): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-model-persist-"));
  roots.push(root);
  const homeDirectory = path.join(root, "home");
  const workspaceRoot = path.join(root, "workspace");
  mkdirSync(homeDirectory, { mode: 0o700 });
  mkdirSync(workspaceRoot, { mode: 0o700 });
  return {
    homeDirectory,
    workspaceRoot,
    configDirectory: path.join(homeDirectory, ".nexora"),
    configPath: path.join(homeDirectory, ".nexora", "config.jsonc"),
  };
}

function writePrivateConfig(f: Fixture, text: string, name = "config.jsonc"): string {
  mkdirSync(f.configDirectory, { mode: 0o700, recursive: true });
  const file = path.join(f.configDirectory, name);
  writeFileSync(file, text, { mode: 0o600 });
  return file;
}

const selection = { provider: "gateway", id: "chat-model" };

describe("spliceModelSelectionIntoJsonc", () => {
  it("inserts model with the document's indentation and preserves comments and fields", () => {
    const source = [
      "{",
      "  // keep this comment",
      "    \"schemaVersion\": 1,",
      "    \"allowModelNetwork\": true",
      "}",
      "",
    ].join("\n");
    const merged = spliceModelSelectionIntoJsonc(source, selection);
    expect(merged).toContain("// keep this comment");
    expect(merged).toContain('"allowModelNetwork": true');
    expect(merged).toContain('    "model": { "provider": "gateway", "id": "chat-model" }');
    expect(parseConfigDocument(parseJsonc(merged))).toMatchObject({ model: selection, allowModelNetwork: true });
  });

  it("replaces only the top-level model value and keeps trailing comments", () => {
    const source = [
      "{",
      "  \"schemaVersion\": 1,",
      "  \"model\": { \"provider\": \"openai\", \"id\": \"old\" }, // keep me",
      "  \"tui\": { \"updateCheck\": false }",
      "}",
      "",
    ].join("\n");
    const merged = spliceModelSelectionIntoJsonc(source, selection);
    expect(merged).toContain('// keep me');
    expect(merged).toContain('"tui": { "updateCheck": false }');
    expect(merged).not.toContain('"old"');
    expect(parseConfigDocument(parseJsonc(merged))).toMatchObject({ model: selection });
  });

  it("appends independently of the legacy `model` string alias", () => {
    const source = '{\n  "schemaVersion": 1,\n  "model": "gpt-5"\n}\n';
    const merged = spliceModelSelectionIntoJsonc(source, selection);
    expect(parseConfigDocument(parseJsonc(merged))).toMatchObject({ model: selection });
  });

  it("supports a trailing comma style", () => {
    const source = '{\n  "schemaVersion": 1,\n}\n';
    const merged = spliceModelSelectionIntoJsonc(source, selection);
    expect(merged).toBe('{\n  "schemaVersion": 1,\n  "model": { "provider": "gateway", "id": "chat-model" },\n}\n');
    expect(parseConfigDocument(parseJsonc(merged))).toMatchObject({ model: selection });
  });

  it("keeps single-line documents single-line", () => {
    const source = '{ "schemaVersion": 1 }';
    const merged = spliceModelSelectionIntoJsonc(source, selection);
    expect(merged).toBe('{ "schemaVersion": 1, "model": { "provider": "gateway", "id": "chat-model" } }');
    expect(parseConfigDocument(parseJsonc(merged))).toMatchObject({ model: selection });
  });
});

describe("spliceModelSelectionIntoToml", () => {
  it("replaces a top-level model assignment and keeps comments and tables", () => {
    const source = [
      "# keep this comment",
      'model = "gpt-5" # inline comment',
      'approval_policy = "on-request"',
      "",
      "[tui]",
      "updateCheck = false",
      "",
    ].join("\n");
    const merged = spliceModelSelectionIntoToml(source, selection);
    expect(merged).toContain("# keep this comment");
    expect(merged).toContain("# inline comment");
    expect(merged).toContain('approval_policy = "on-request"');
    expect(merged).toContain("[tui]\nupdateCheck = false");
    expect(merged).toContain('model = { provider = "gateway", id = "chat-model" }');
    const parsed = parseToml(merged) as Record<string, unknown>;
    expect(parseConfigDocument({ schemaVersion: 1, ...parsed })).toMatchObject({ model: selection });
  });

  it("inserts before the first table header", () => {
    const source = [
      "# comment",
      'approval_policy = "on-request"',
      "",
      "[tui]",
      "updateCheck = false",
      "",
    ].join("\n");
    const merged = spliceModelSelectionIntoToml(source, selection);
    const modelIndex = merged.indexOf('model = { provider = "gateway", id = "chat-model" }');
    const tableIndex = merged.indexOf("[tui]");
    expect(modelIndex).toBeGreaterThan(0);
    expect(modelIndex).toBeLessThan(tableIndex);
    const parsed = parseToml(merged) as Record<string, unknown>;
    expect(parseConfigDocument({ schemaVersion: 1, ...parsed })).toMatchObject({ model: selection });
  });
});

describe("persistUserModelSelection", () => {
  it("creates a minimal config plus model when no user config exists", () => {
    const f = fixture();
    const result = persistUserModelSelection(selection, { homeDirectory: f.homeDirectory });
    expect(result).toEqual({ ok: true });
    if (process.platform !== "win32") {
      expect(statSync(f.configDirectory).mode & 0o777).toBe(0o700);
      expect(statSync(f.configPath).mode & 0o777).toBe(0o600);
    }
    const text = readFileSync(f.configPath, "utf8");
    expect(text).toContain('"schemaVersion": 1');
    expect(text).toContain('"model": { "provider": "gateway", "id": "chat-model" }');
    expect(parseConfigDocument(parseJsonc(text))).toMatchObject({ model: selection });
    expect(readdirSync(f.configDirectory)).toEqual(["config.jsonc"]);
  });

  it("preserves existing fields, comments and indentation", () => {
    const f = fixture();
    const original = [
      "{",
      "  // operator note",
      "    \"schemaVersion\": 1,",
      "    \"allowModelNetwork\": true,",
      "    \"tui\": { \"updateCheck\": false }",
      "}",
      "",
    ].join("\n");
    writePrivateConfig(f, original);
    expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: true });
    const text = readFileSync(f.configPath, "utf8");
    expect(text).toContain("// operator note");
    expect(text).toContain('"allowModelNetwork": true');
    expect(text).toContain('"tui": { "updateCheck": false }');
    expect(text).toContain('    "model": { "provider": "gateway", "id": "chat-model" }');
  });

  it("replaces an existing model selection", () => {
    const f = fixture();
    writePrivateConfig(f, '{\n  "schemaVersion": 1,\n  "model": { "provider": "openai", "id": "old-model" }\n}\n');
    expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: true });
    const text = readFileSync(f.configPath, "utf8");
    expect(text).toContain('{ "provider": "gateway", "id": "chat-model" }');
    expect(text).not.toContain("old-model");
    expect(parseConfigDocument(parseJsonc(text))).toMatchObject({ model: selection });
  });

  it("lets the new model override legacy provider/modelName and resolves to it via readCliConfiguration", () => {
    const f = fixture();
    writePrivateConfig(f, JSON.stringify({
      schemaVersion: 1,
      provider: "openai",
      modelName: "legacy-model",
      providers: {
        gateway: { kind: "openai-chat", baseUrl: "https://example.invalid/v1", models: [] },
      },
    }, null, 2));
    expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: true });
    const text = readFileSync(f.configPath, "utf8");
    expect(text).toContain('"provider": "openai"');
    expect(text).toContain('"modelName": "legacy-model"');

    const configuration = readCliConfiguration(["--workspace", f.workspaceRoot], "tui", {
      homeDirectory: f.homeDirectory,
      environment: {},
    });
    expect(configuration.config.model).toEqual(selection);
    expect(configuration.config.modelName).toBe("chat-model");
    expect(configuration.config.provider).toBe("openai");
  });

  it("does not overwrite when the original or merged document fails validation", () => {
    const f1 = fixture();
    const malformed = '{\n  "schemaVersion": 1,\n  "model": { "provider": "openai", "id": "old" }\n';
    writePrivateConfig(f1, malformed);
    const first = persistUserModelSelection(selection, { homeDirectory: f1.homeDirectory });
    expect(first).toEqual({ ok: false, code: "model_persist_invalid" });
    expect(readFileSync(f1.configPath, "utf8")).toBe(malformed);

    const f2 = fixture();
    const conflict = JSON.stringify({
      schemaVersion: 1,
      model_provider: "openai",
      model: { provider: "openai", id: "old" },
    });
    writePrivateConfig(f2, conflict);
    const second = persistUserModelSelection(selection, { homeDirectory: f2.homeDirectory });
    expect(second).toEqual({ ok: false, code: "model_persist_invalid" });
    expect(readFileSync(f2.configPath, "utf8")).toBe(conflict);
  });

  it("rejects invalid selections without touching the filesystem", () => {
    const f = fixture();
    const result = persistUserModelSelection({ provider: "BAD Provider", id: "secret-id-123" }, { homeDirectory: f.homeDirectory });
    expect(result).toEqual({ ok: false, code: "model_persist_invalid_selection" });
    expect(existsSync(f.configDirectory)).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret-id-123");
    expect(JSON.stringify(result)).not.toContain(f.homeDirectory);
    expect(modelPersistErrorCodes).toContain((result as { code: string }).code);
  });

  posixIt("refuses overly broad directory or file permissions without overwriting", () => {
    const f = fixture();
    const original = '{\n  "schemaVersion": 1\n}\n';
    writePrivateConfig(f, original);

    chmodSync(f.configPath, 0o644);
    expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: false, code: "model_persist_unreadable" });
    expect(readFileSync(f.configPath, "utf8")).toBe(original);
    chmodSync(f.configPath, 0o600);

    chmodSync(f.configDirectory, 0o755);
    try {
      expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: false, code: "model_persist_unreadable" });
      expect(readFileSync(f.configPath, "utf8")).toBe(original);
    } finally {
      chmodSync(f.configDirectory, 0o700);
    }
  });

  posixIt("refuses a symlinked user config without overwriting it or its target", () => {
    const f = fixture();
    mkdirSync(f.configDirectory, { mode: 0o700, recursive: true });
    const target = path.join(f.homeDirectory, "target.jsonc");
    writeFileSync(target, '{\n  "schemaVersion": 1\n}\n', { mode: 0o600 });
    symlinkSync(target, f.configPath);
    expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: false, code: "model_persist_unreadable" });
    expect(lstatSync(f.configPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe('{\n  "schemaVersion": 1\n}\n');
  });

  posixIt("writes atomically with 0600 permissions and leaves no temp files", () => {
    const f = fixture();
    writePrivateConfig(f, '{\n  "schemaVersion": 1,\n  "allowModelNetwork": true\n}\n');
    chmodSync(f.configPath, 0o600);
    expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: true });
    expect(statSync(f.configPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(f.configDirectory)).toEqual(["config.jsonc"]);
  });

  posixIt("reports a fixed write failure code and leaves the original intact", () => {
    const f = fixture();
    const original = '{\n  "schemaVersion": 1\n}\n';
    writePrivateConfig(f, original);
    chmodSync(f.configDirectory, 0o500);
    try {
      expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: false, code: "model_persist_write_failed" });
      expect(readFileSync(f.configPath, "utf8")).toBe(original);
    } finally {
      chmodSync(f.configDirectory, 0o700);
    }
  });

  it("supports replacing a top-level model in config.toml and resolves it", () => {
    const f = fixture();
    const tomlPath = path.join(f.configDirectory, "config.toml");
    writePrivateConfig(f, [
      "# keep comment",
      'model = "gpt-5"',
      'approval_policy = "on-request"',
      "",
      "[tui]",
      "updateCheck = false",
      "",
    ].join("\n"), "config.toml");
    const result = persistUserModelSelection({ provider: "openai", id: "gpt-5.1" }, { homeDirectory: f.homeDirectory });
    expect(result).toEqual({ ok: true });
    const text = readFileSync(tomlPath, "utf8");
    expect(text).toContain("# keep comment");
    expect(text).toContain('model = { provider = "openai", id = "gpt-5.1" }');
    expect(text).toContain('approval_policy = "on-request"');
    expect(text).toContain("[tui]\nupdateCheck = false");
    const parsed = parseToml(text) as Record<string, unknown>;
    expect(parseConfigDocument({ schemaVersion: 1, ...parsed })).toMatchObject({ model: { provider: "openai", id: "gpt-5.1" } });
    expect(readdirSync(f.configDirectory)).toEqual(["config.toml"]);

    const configuration = readCliConfiguration(["--workspace", f.workspaceRoot], "tui", {
      homeDirectory: f.homeDirectory,
      environment: {},
    });
    expect(configuration.config.model).toEqual({ provider: "openai", id: "gpt-5.1" });
  });

  it("inserts model into config.toml before the first table header", () => {
    const f = fixture();
    writePrivateConfig(f, [
      "# comment",
      'approval_policy = "on-request"',
      "",
      "[tui]",
      "updateCheck = false",
      "",
    ].join("\n"), "config.toml");
    expect(persistUserModelSelection({ provider: "openai", id: "gpt-5.1" }, { homeDirectory: f.homeDirectory })).toEqual({ ok: true });
    const text = readFileSync(path.join(f.configDirectory, "config.toml"), "utf8");
    const modelIndex = text.indexOf('model = { provider = "openai", id = "gpt-5.1" }');
    const tableIndex = text.indexOf("[tui]");
    expect(modelIndex).toBeGreaterThanOrEqual(0);
    expect(modelIndex).toBeLessThan(tableIndex);
    expect(text).toContain("# comment");
  });

  it("fails with model_persist_unsupported for dotted model keys in config.toml without overwriting", () => {
    const f = fixture();
    const original = [
      'model.provider = "openai"',
      'model.id = "old-model"',
      "",
      "[tui]",
      "updateCheck = false",
      "",
    ].join("\n");
    writePrivateConfig(f, original, "config.toml");
    expect(persistUserModelSelection(selection, { homeDirectory: f.homeDirectory })).toEqual({ ok: false, code: "model_persist_unsupported" });
    expect(readFileSync(path.join(f.configDirectory, "config.toml"), "utf8")).toBe(original);
  });

  it("never echoes paths or file content in failure codes", () => {
    const f = fixture();
    const secret = "sk-secret-token-value";
    writePrivateConfig(f, `{\n  "schemaVersion": 1,\n  "unknownField": "${secret}"\n}\n`);
    const result = persistUserModelSelection(selection, { homeDirectory: f.homeDirectory });
    expect(result.ok).toBe(false);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(realpathSync(f.homeDirectory));
    expect(serialized).not.toContain(".nexora");
    if (!result.ok) expect(modelPersistErrorCodes).toContain(result.code);
  });
});
