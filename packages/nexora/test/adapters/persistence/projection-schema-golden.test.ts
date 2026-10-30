import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SqliteProjectionCore } from "../../../src/adapters/persistence/sqlite-projection-core.js";

interface SchemaObject {
  readonly type: unknown;
  readonly name: unknown;
  readonly table: unknown;
  readonly sql: string | null;
}

const golden = JSON.parse(
  readFileSync(new URL("../../fixtures/projection-schema-v1.json", import.meta.url), "utf8"),
) as { readonly userVersion: number; readonly objects: readonly SchemaObject[] };

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function databasePath(): string {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-projection-schema-"));
  roots.push(root);
  return path.join(root, "projection.sqlite");
}

async function dumpSchema(file: string): Promise<{ userVersion: number; objects: readonly SchemaObject[] }> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(file);
  try {
    const version = database.prepare("PRAGMA user_version").get() as { user_version: number };
    const rows = database
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all() as unknown as readonly { type: string; name: string; tbl_name: string; sql: string | null }[];
    return {
      userVersion: version.user_version,
      objects: rows.map((row) => ({
        type: row.type,
        name: row.name,
        table: row.tbl_name,
        sql: row.sql === null ? null : row.sql.replace(/\s+/g, " ").trim(),
      })),
    };
  } finally {
    database.close();
  }
}

describe("projection schema golden", () => {
  it("creates exactly the pinned v1 schema", async () => {
    const file = databasePath();
    const core = await SqliteProjectionCore.open({ databasePath: file });
    core.close();

    expect(await dumpSchema(file)).toEqual(golden);
  });

  it("reopens an existing v1 database without rewriting the schema", async () => {
    const file = databasePath();
    const first = await SqliteProjectionCore.open({ databasePath: file });
    first.close();
    const before = await dumpSchema(file);

    const second = await SqliteProjectionCore.open({ databasePath: file });
    second.close();

    expect(await dumpSchema(file)).toEqual(before);
  });
});
