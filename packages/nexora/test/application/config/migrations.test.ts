import { describe, expect, it } from "vitest";

import {
  applyConfigMigrations,
  configMigrations,
  currentConfigSchemaVersion,
  planConfigMigration,
  readConfigSchemaVersion,
  type ConfigMigration,
} from "../../../src/application/config/migrations.js";

function step(from: number, to: number, patch: Record<string, unknown> = {}): ConfigMigration {
  return {
    from,
    to,
    describe: `${from}->${to}`,
    migrate: (document) => ({ ...document, ...patch }),
  };
}

describe("configuration migrations", () => {
  it("ships one contiguous step per version and ends at the current version", () => {
    expect(currentConfigSchemaVersion).toBe(2);
    expect(configMigrations.map((migration) => [migration.from, migration.to])).toEqual([[1, 2]]);
    expect(configMigrations.at(-1)!.to).toBe(currentConfigSchemaVersion);
  });

  it("migrates a version 1 document without changing its fields", () => {
    const source = { schemaVersion: 1, modelName: "kept" };
    const applied = applyConfigMigrations(source);
    expect(applied.document).toEqual({ schemaVersion: 2, modelName: "kept" });
    expect(applied.steps).toHaveLength(1);
  });

  it("reads only a positive safe integer version", () => {
    expect(readConfigSchemaVersion({ schemaVersion: 1 })).toBe(1);
    for (const value of [{}, { schemaVersion: 0 }, { schemaVersion: -1 }, { schemaVersion: 1.5 }, { schemaVersion: "1" }, null, []]) {
      expect(readConfigSchemaVersion(value)).toBeNull();
    }
  });

  it("reports current, newer and malformed versions distinctly", () => {
    expect(planConfigMigration({ schemaVersion: 2 })).toEqual({ status: "current", version: 2 });
    expect(planConfigMigration({ schemaVersion: 1 })).toMatchObject({ status: "required", version: 1 });
    expect(planConfigMigration({ schemaVersion: 3 })).toEqual({ status: "unsupported", version: 3, reason: "newer" });
    expect(planConfigMigration({ schemaVersion: 0 })).toEqual({ status: "unsupported", version: 0, reason: "unknown" });
    expect(planConfigMigration({})).toEqual({ status: "unsupported", version: 0, reason: "unknown" });
  });

  it("chains contiguous forward steps and pins the target version", () => {
    const registry = [step(1, 2, { modelName: "migrated" }), step(2, 3, { retryPolicy: { maxAttempts: 2 } })];

    const plan = planConfigMigration({ schemaVersion: 1 }, registry, 3);
    expect(plan).toMatchObject({ status: "required", version: 1 });
    expect(plan.status === "required" ? plan.steps.map((entry) => entry.describe) : []).toEqual(["1->2", "2->3"]);

    const applied = applyConfigMigrations({ schemaVersion: 1 }, registry, 3);
    expect(applied.document).toEqual({ schemaVersion: 3, modelName: "migrated", retryPolicy: { maxAttempts: 2 } });
    expect(applied.steps).toHaveLength(2);
  });

  it("rejects gaps, skipped versions and backwards steps", () => {
    expect(planConfigMigration({ schemaVersion: 1 }, [step(1, 3)], 3)).toEqual({ status: "unsupported", version: 1, reason: "unknown" });
    expect(planConfigMigration({ schemaVersion: 1 }, [step(2, 3)], 3)).toEqual({ status: "unsupported", version: 1, reason: "unknown" });
    expect(planConfigMigration({ schemaVersion: 1 }, [step(1, 0)], 3)).toEqual({ status: "unsupported", version: 1, reason: "unknown" });
    expect(planConfigMigration({ schemaVersion: 2 }, [step(1, 2)], 1)).toEqual({ status: "unsupported", version: 2, reason: "newer" });
  });

  it("returns a copy for an already current document instead of migrating it", () => {
    const source = { schemaVersion: 2, modelName: "kept" };
    const applied = applyConfigMigrations(source, [], 2);
    expect(applied.steps).toEqual([]);
    expect(applied.document).toEqual(source);
    expect(applied.document).not.toBe(source);
  });

  it("refuses to apply an unplannable migration", () => {
    expect(() => applyConfigMigrations({ schemaVersion: 3 }, [], 2)).toThrow(TypeError);
  });
});
