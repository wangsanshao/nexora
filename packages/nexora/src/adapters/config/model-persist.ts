import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

import {
  ModelPersistError,
  spliceModelSelectionIntoJsonc,
  spliceModelSelectionIntoToml,
  type ModelPersistResult,
} from "../../application/config/model-selection.js";
import { currentConfigSchemaVersion, parseConfigDocument } from "../../application/config/schema.js";
import { assertConfigDirectory, configurationHome, readConfigLayer } from "./config-files.js";
import { parseJsonc } from "./jsonc.js";
import { parseToml } from "./toml.js";

/**
 * Persists a TUI `/model` switch into the user configuration layer only
 * (`~/.nexora/config.jsonc`, or an existing `config.toml`). It never reads or
 * writes project configuration. The document is edited by splice so unrelated
 * fields, comments and formatting stay intact; the merged text is parsed and
 * schema-validated before an atomic 0600 temp-file rename replaces the file.
 * Any failure leaves the original file untouched and returns a fixed code.
 */
export interface PersistUserModelSelectionOptions {
  readonly homeDirectory?: string;
}

function validateSelection(selection: unknown): { readonly provider: string; readonly id: string } | null {
  if (typeof selection !== "object" || selection === null) return null;
  const candidate = selection as { readonly provider?: unknown; readonly id?: unknown };
  if (typeof candidate.provider !== "string" || typeof candidate.id !== "string") return null;
  try {
    parseConfigDocument({ schemaVersion: 1, model: { provider: candidate.provider, id: candidate.id } });
    return { provider: candidate.provider, id: candidate.id };
  } catch {
    return null;
  }
}

function parseJsoncAndValidate(text: string): unknown {
  const parsed: unknown = parseJsonc(text);
  parseConfigDocument(parsed);
  return parsed;
}

function parseTomlAndValidate(text: string): unknown {
  const parsed: unknown = parseToml(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ModelPersistError("model_persist_invalid");
  }
  const record = parsed as Record<string, unknown>;
  const withVersion = Object.hasOwn(record, "schemaVersion")
    ? record
    : { schemaVersion: currentConfigSchemaVersion, ...record };
  parseConfigDocument(withVersion);
  return record;
}

function documentHasModel(document: unknown, selection: { readonly provider: string; readonly id: string }): boolean {
  if (typeof document !== "object" || document === null || Array.isArray(document)) return false;
  const model = (document as Record<string, unknown>)["model"];
  if (typeof model !== "object" || model === null || Array.isArray(model)) return false;
  const record = model as Record<string, unknown>;
  return record["provider"] === selection.provider && record["id"] === selection.id;
}

function readMergedText(
  layer: ReturnType<typeof readConfigLayer>,
  selection: { readonly provider: string; readonly id: string },
): { readonly fileName: "config.jsonc" | "config.toml"; readonly text: string } | ModelPersistResult {
  if (layer === null) {
    const base = '{\n  "schemaVersion": 1\n}\n';
    try {
      const merged = spliceModelSelectionIntoJsonc(base, selection);
      const parsed = parseJsoncAndValidate(merged);
      if (!documentHasModel(parsed, selection)) return { ok: false, code: "model_persist_invalid" };
      return { fileName: "config.jsonc", text: merged };
    } catch (error) {
      return { ok: false, code: error instanceof ModelPersistError ? error.code : "model_persist_invalid" };
    }
  }
  if (layer.name === "config.toml") {
    try {
      const original = layer.snapshot.text;
      parseTomlAndValidate(original);
      const merged = spliceModelSelectionIntoToml(original, selection);
      const parsed = parseTomlAndValidate(merged);
      if (!documentHasModel(parsed, selection)) return { ok: false, code: "model_persist_invalid" };
      return { fileName: "config.toml", text: merged };
    } catch (error) {
      if (error instanceof ModelPersistError) return { ok: false, code: error.code };
      return { ok: false, code: "model_persist_invalid" };
    }
  }
  try {
    const original = layer.snapshot.text;
    parseJsoncAndValidate(original);
    const merged = spliceModelSelectionIntoJsonc(original, selection);
    const parsed = parseJsoncAndValidate(merged);
    if (!documentHasModel(parsed, selection)) return { ok: false, code: "model_persist_invalid" };
    return { fileName: "config.jsonc", text: merged };
  } catch (error) {
    return { ok: false, code: error instanceof ModelPersistError ? error.code : "model_persist_invalid" };
  }
}

function ensureConfigDirectory(home: string): string | null {
  const directory = path.join(home, ".nexora");
  try {
    assertConfigDirectory(directory, true);
    return directory;
  } catch (error) {
    const missing = typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
    if (!missing) return null;
  }
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch {
    return null;
  }
  return directory;
}

/** Atomic write: a private temp file (0600) in the same directory, fsync, then rename over the target. */
function writeConfigFile(directory: string, fileName: string, text: string): boolean {
  const filePath = path.join(directory, fileName);
  const temporary = path.join(directory, `.config-${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    writeSync(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, filePath);
    return true;
  } catch {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch { /* the temp file may not exist */ }
    return false;
  }
}

export function persistUserModelSelection(
  selection: { readonly provider: string; readonly id: string },
  options: PersistUserModelSelectionOptions = {},
): ModelPersistResult {
  const normalized = validateSelection(selection);
  if (normalized === null) return { ok: false, code: "model_persist_invalid_selection" };
  try {
    let home: string;
    try {
      home = configurationHome(options.homeDirectory);
    } catch {
      return { ok: false, code: "model_persist_unreadable" };
    }
    let layer: ReturnType<typeof readConfigLayer>;
    try {
      layer = readConfigLayer(home, true);
    } catch {
      return { ok: false, code: "model_persist_unreadable" };
    }
    const merged = readMergedText(layer, normalized);
    if ("ok" in merged) return merged;
    const directory = ensureConfigDirectory(home);
    if (directory === null) return { ok: false, code: "model_persist_write_failed" };
    if (!writeConfigFile(directory, merged.fileName, merged.text)) {
      return { ok: false, code: "model_persist_write_failed" };
    }
    return { ok: true };
  } catch {
    return { ok: false, code: "model_persist_failed" };
  }
}
