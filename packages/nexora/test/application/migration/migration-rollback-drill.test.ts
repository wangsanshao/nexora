import { describe, expect, it } from "vitest";

import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import type { JsonValue } from "../../../src/domain/json-value.js";
import { MigrationChain, MigrationError } from "../../../src/application/migration/migration-chain.js";
import { ConfigError } from "../../../src/application/config/schema.js";
import { applyConfigMigrations, configMigrationChain } from "../../../src/application/config/migrations.js";

/**
 * Rollback drill for the config migration mechanism.
 *
 * Nexora has not shipped, so there is no real on-disk document older than the
 * current `schemaVersion: 1`. The drill therefore constructs a *historical
 * fixture* and a migration chain that mirrors how the config format is expected
 * to evolve after 1.0, then proves the chain upgrades and rolls back without
 * losing data (ADR-0016's "construct a fixture, migrate, roll back" path).
 *
 * The drill chain models two released-format changes:
 *  - v1 -> v2: the legacy `provider` + `modelName` pair folds into `model`
 *    ({ provider, id }), matching the ADR-0045 model-selection shape.
 *  - v2 -> v3: the top-level `service_tier` leaf folds into
 *    `modelParameters.service_tier`, matching the ADR-0047 fold.
 * Both steps are invertible, so rollback restores the exact v1 bytes.
 */

type ConfigDocument = Record<string, unknown>;

const drillChain = new MigrationChain<ConfigDocument>()
  .add({
    from: 1,
    to: 2,
    migrate: (document) => {
      const { schemaVersion, provider, modelName, ...rest } = document;
      const next: ConfigDocument = { schemaVersion: 2, ...rest };
      if (provider !== undefined || modelName !== undefined) {
        next["model"] = { provider, id: modelName };
      }
      return next;
    },
    rollback: (document) => {
      const { schemaVersion, model, ...rest } = document;
      const next: ConfigDocument = { schemaVersion: 1, ...rest };
      const selection = model as { readonly provider?: unknown; readonly id?: unknown } | undefined;
      if (selection !== undefined) {
        if (selection.provider !== undefined) next["provider"] = selection.provider;
        if (selection.id !== undefined) next["modelName"] = selection.id;
      }
      return next;
    },
  })
  .add({
    from: 2,
    to: 3,
    migrate: (document) => {
      const { schemaVersion, service_tier, modelParameters, ...rest } = document;
      const next: ConfigDocument = { schemaVersion: 3, ...rest };
      if (service_tier !== undefined) {
        const parameters = (modelParameters ?? {}) as ConfigDocument;
        next["modelParameters"] = { ...parameters, service_tier };
      } else if (modelParameters !== undefined) {
        next["modelParameters"] = modelParameters;
      }
      return next;
    },
    rollback: (document) => {
      const { schemaVersion, modelParameters, ...rest } = document;
      const next: ConfigDocument = { schemaVersion: 2, ...rest };
      const parameters = modelParameters as ConfigDocument | undefined;
      if (parameters !== undefined) {
        const { service_tier, ...withoutTier } = parameters;
        if (service_tier !== undefined) next["service_tier"] = service_tier;
        if (Object.keys(withoutTier).length > 0) next["modelParameters"] = withoutTier;
      }
      return next;
    },
  });

/** A v1 document as 1.0 would have written it, before model selection existed. */
const v1Fixture: ConfigDocument = {
  schemaVersion: 1,
  provider: "openai",
  modelName: "gpt-4o",
  service_tier: "flex",
  modelParameters: { temperature: 0.5 },
};

function canonical(document: ConfigDocument): string {
  return hashCanonicalJson(document as unknown as JsonValue);
}

describe("config migration rollback drill", () => {
  it("upgrades a historical v1 fixture to v3 in memory", () => {
    const migrated = drillChain.migrate(v1Fixture, 1, 3);
    expect(migrated).toEqual({
      schemaVersion: 3,
      model: { provider: "openai", id: "gpt-4o" },
      modelParameters: { temperature: 0.5, service_tier: "flex" },
    });
  });

  it("rolls the migrated document back to the exact original bytes", () => {
    const migrated = drillChain.migrate(v1Fixture, 1, 3);
    const restored = drillChain.rollback(migrated, 3, 1);
    expect(restored).toEqual(v1Fixture);
    expect(canonical(restored)).toBe(canonical(v1Fixture));
  });

  it("preserves data integrity across a migrate-then-rollback round trip", () => {
    // The strongest check available: canonical content hash of the original
    // equals the hash of the rollback result, so nothing was dropped, reordered
    // into a different meaning, or otherwise damaged.
    const roundTripped = drillChain.rollback(drillChain.migrate(v1Fixture, 1, 3), 3, 1);
    expect(canonical(roundTripped)).toBe(canonical(v1Fixture));
  });

  it("routes the same walk through the config migration seam", () => {
    const migrated = applyConfigMigrations(v1Fixture, 1, 3, drillChain);
    expect(migrated).toEqual({
      schemaVersion: 3,
      model: { provider: "openai", id: "gpt-4o" },
      modelParameters: { temperature: 0.5, service_tier: "flex" },
    });
  });

  it("fails closed when a historical version has no migration path", () => {
    // The production chain is empty pre-1.0: an older-than-current document has
    // no registered steps and must fail closed rather than be half-migrated.
    expect(configMigrationChain.size).toBe(0);
    try {
      applyConfigMigrations(v1Fixture, 1, 2);
      expect.fail("a missing migration path must fail closed");
    } catch (error) {
      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).code).toBe("MIGRATION_PATH_MISSING");
    }
  });

  it("exposes a distinct, readable CONFIG_MIGRATION_MISSING code", () => {
    const error = new ConfigError("CONFIG_MIGRATION_MISSING");
    expect(error.code).toBe("CONFIG_MIGRATION_MISSING");
    expect(error.message).toBe("Configuration schemaVersion predates this runtime and has no migration path.");
  });
});
