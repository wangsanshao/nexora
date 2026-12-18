import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Structural guarantee for ADR-0049 invariant 4: nothing that expands or finds
 * commands can reach the code that runs tools, asks for approval, starts a
 * process or changes configuration. The repository has no import-boundary
 * linter, so this reads the import statements directly.
 */

const sourceRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "src");

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const full = path.join(directory, name);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (name.endsWith(".ts")) found.push(full);
  }
  return found;
}

/** Source without comments, so prose such as `from "x"` in a doc comment is not an import. */
function codeOf(file: string): string {
  return readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
}

function specifiers(file: string): string[] {
  const text = codeOf(file);
  const found: string[] = [];
  for (const match of text.matchAll(/\bfrom\s+["']([^"']+)["']/gu)) found.push(match[1]!);
  for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu)) found.push(match[1]!);
  for (const match of text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu)) found.push(match[1]!);
  for (const match of text.matchAll(/^import\s+["']([^"']+)["']/gmu)) found.push(match[1]!);
  return found;
}

/** Where an import lands, relative to `src/`, for relative specifiers; the specifier itself otherwise. */
function resolveSpecifier(file: string, specifier: string): string {
  if (!specifier.startsWith(".")) return specifier;
  return path.relative(sourceRoot, path.resolve(path.dirname(file), specifier)).split(path.sep).join("/");
}

const pureDirectory = path.join(sourceRoot, "application", "commands");
const adapterDirectory = path.join(sourceRoot, "adapters", "commands");

describe("custom command module boundaries", () => {
  it("finds the modules it is meant to guard", () => {
    expect(sourceFiles(pureDirectory).length).toBeGreaterThanOrEqual(6);
    expect(sourceFiles(adapterDirectory).length).toBeGreaterThanOrEqual(2);
  });

  it("keeps application/commands pure: it imports only its own files and nothing from node", () => {
    for (const file of sourceFiles(pureDirectory)) {
      for (const specifier of specifiers(file)) {
        const where = resolveSpecifier(file, specifier);
        expect(where.startsWith("application/commands/"), `${path.basename(file)} imports ${specifier}`).toBe(true);
      }
    }
  });

  it("limits adapters/commands to the file system primitives, the config directory checks and the pure core", () => {
    const allowed = new Set([
      "node:fs",
      "node:path",
      "adapters/fs/bounded-file.js",
      "adapters/config/config-files.js",
    ]);
    for (const file of sourceFiles(adapterDirectory)) {
      for (const specifier of specifiers(file)) {
        const where = resolveSpecifier(file, specifier);
        const ok = allowed.has(where) || where.startsWith("application/commands/") || where.startsWith("adapters/commands/");
        expect(ok, `${path.basename(file)} imports ${specifier}`).toBe(true);
      }
    }
  });

  it("never names the execution, approval, policy, tool or process modules", () => {
    const forbidden = [
      "application/tools", "application/approval", "application/actor", "application/client", "application/config",
      "adapters/process", "adapters/tools", "adapters/mcp", "ports/process-exec-backend", "domain/policy",
      "node:child_process", "node:worker_threads", "node:vm", "node:net", "node:http", "node:https", "node:dns", "execa",
    ];
    for (const directory of [pureDirectory, adapterDirectory]) {
      for (const file of sourceFiles(directory)) {
        const text = codeOf(file);
        for (const name of forbidden) expect(text.includes(name), `${path.basename(file)} mentions ${name}`).toBe(false);
        expect(/\beval\s*\(|new\s+Function\s*\(|\bspawn\s*\(|\bexecSync\s*\(|\bexecFile/u.test(text), path.basename(file)).toBe(false);
      }
    }
  });

  it("has a parse result with no field that could carry policy, tools or a model choice", () => {
    const parse = readFileSync(path.join(pureDirectory, "parse.ts"), "utf8");
    const result = /export interface ParsedCommandFile \{([\s\S]*?)\n\}/u.exec(parse)?.[1] ?? "";
    const fields = [...result.matchAll(/readonly (\w+):/gu)].map((match) => match[1]);
    expect(fields.sort()).toEqual(["argumentHint", "body", "description", "descriptionFromFrontmatter", "ignoredKeys", "usesPlaceholders", "warnings"]);
  });

  it("expands commands from the surface through one function that returns text and provenance only", () => {
    const invoke = readFileSync(path.join(pureDirectory, "invoke.ts"), "utf8");
    // `\r?\n` so the blank line still matches a Windows CRLF checkout.
    const result = /export type InvokeResult =([\s\S]*?)\r?\n\r?\n/u.exec(invoke)?.[1] ?? "";
    expect(result).toContain("expanded: ExpandedCommand");
    expect(result).not.toMatch(/config|policy|approval|permission|sandbox|tool|model/iu);
  });
});
