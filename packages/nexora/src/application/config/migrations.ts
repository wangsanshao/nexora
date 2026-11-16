/**
 * Forward-only configuration migration planning.
 *
 * Migrations must be contiguous and forward only, and a document that cannot be
 * brought to the current version is reported as unsupported instead of being
 * silently reinterpreted.
 *
 * Migration is applied in memory during load. Rewriting a user file on disk is
 * a separate, explicit operation that must add a durable backup and an atomic
 * replace before it can be enabled (ADR-0016).
 */

export const currentConfigSchemaVersion = 4;

export interface ConfigMigration {
  readonly from: number;
  readonly to: number;
  readonly describe: string;
  /** Returns the next version's document; validation happens afterwards. */
  readonly migrate: (document: Readonly<Record<string, unknown>>) => Record<string, unknown>;
}

/**
 * 1 → 2 adds the optional `mcp` block. 2 → 3 replaces the `provider` +
 * `modelName` pair with `model: { provider, id }` and adds `providers`. 3 → 4
 * only declares the Codex-compatible key set (docs/CODEX_CONFIG_ALIGNMENT.md).
 */
export const configMigrations: readonly ConfigMigration[] = Object.freeze([
  Object.freeze({
    from: 1,
    to: 2,
    describe: "add optional MCP server configuration",
    migrate: (document: Readonly<Record<string, unknown>>): Record<string, unknown> => ({ ...document }),
  }),
  Object.freeze({
    from: 2,
    to: 3,
    describe: "select the model through model.provider and model.id",
    migrate: (document: Readonly<Record<string, unknown>>): Record<string, unknown> => {
      const { provider, modelName, ...rest } = document;
      if (rest["model"] !== undefined || (provider !== undefined && modelName !== undefined)) {
        return provider === undefined && modelName === undefined
          ? rest
          : { ...rest, ...(rest["model"] !== undefined ? {} : { model: { provider, id: modelName } }) };
      }
      // A document with only one half of the pair keeps it: folding an
      // incomplete selection would silently discard the value.
      return {
        ...rest,
        ...(provider === undefined ? {} : { provider }),
        ...(modelName === undefined ? {} : { modelName }),
      };
    },
  }),
  Object.freeze({
    from: 3,
    to: 4,
    describe: "declare the Codex-compatible key set",
    // Identity mapping: the Codex spellings (`model` as a string,
    // `model_provider`, `mcp_servers`, ...) are additions to the accepted key
    // set and fold onto existing fields at parse time. A version 3 document is
    // already valid version 4 content; only the declared set of keys changes
    // (仅声明新键集合). Nothing is rewritten and nothing is written to disk.
    migrate: (document: Readonly<Record<string, unknown>>): Record<string, unknown> => ({ ...document }),
  }),
]);

export type ConfigMigrationPlan =
  | { readonly status: "current"; readonly version: number }
  | { readonly status: "required"; readonly version: number; readonly steps: readonly ConfigMigration[] }
  | { readonly status: "unsupported"; readonly version: number; readonly reason: "newer" | "unknown" };

/** Strict integer read; a document without one is malformed, not migratable. */
export function readConfigSchemaVersion(value: unknown): number | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const version = (value as Record<string, unknown>)["schemaVersion"];
  return typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : null;
}

export function planConfigMigration(
  value: unknown,
  registry: readonly ConfigMigration[] = configMigrations,
  target: number = currentConfigSchemaVersion,
): ConfigMigrationPlan {
  const version = readConfigSchemaVersion(value);
  if (version === null) return { status: "unsupported", version: 0, reason: "unknown" };
  if (version === target) return { status: "current", version };
  if (version > target) return { status: "unsupported", version, reason: "newer" };

  const steps: ConfigMigration[] = [];
  let cursor = version;
  while (cursor < target) {
    const step = registry.find((candidate) => candidate.from === cursor);
    // A gap or a skipped version is unsupported: guessing would corrupt config.
    if (step === undefined || step.to !== cursor + 1) {
      return { status: "unsupported", version, reason: "unknown" };
    }
    steps.push(step);
    cursor = step.to;
  }
  return { status: "required", version, steps };
}

export interface AppliedConfigMigration {
  /** Document at the current schema version, ready for strict validation. */
  readonly document: Record<string, unknown>;
  readonly steps: readonly ConfigMigration[];
}

/**
 * Applies the planned steps in order and pins `schemaVersion` to the current
 * version. Field-level validation is the caller's job, so an invalid migration
 * fails at parse time instead of producing a half-migrated document.
 */
export function applyConfigMigrations(
  value: unknown,
  registry: readonly ConfigMigration[] = configMigrations,
  target: number = currentConfigSchemaVersion,
): AppliedConfigMigration {
  const plan = planConfigMigration(value, registry, target);
  if (plan.status === "unsupported") throw new TypeError("Configuration schema version is unsupported");
  const original = { ...(value as Record<string, unknown>) };
  if (plan.status === "current") return { document: original, steps: [] };
  let document = original;
  for (const step of plan.steps) {
    document = { ...step.migrate(document), schemaVersion: step.to };
  }
  return { document, steps: plan.steps };
}
