import { MigrationChain } from "../migration/migration-chain.js";

/**
 * The registration point for on-disk config document migrations.
 *
 * Nexora has not shipped, so the disk format has exactly one version
 * (`schemaVersion: 1`, see `currentConfigSchemaVersion` in `schema.ts`) and
 * there is no older document to read: this chain is intentionally empty. When
 * a released format has to change after 1.0 (ADR-0016), the version is bumped
 * to 2 and a `v1 -> v2` step is registered here — with both `migrate` and
 * `rollback` — so `parseConfigDocument` can upgrade old files in memory.
 * Disk migration (backup, atomic replace, rollback on validation failure) is
 * a separate concern and is still not performed here.
 */
export const configMigrationChain = new MigrationChain<Record<string, unknown>>();

/**
 * Applies the forward migrations that bring a config document from
 * `fromVersion` to `currentVersion` in memory, without touching disk. Missing
 * steps fail closed via `MigrationError` (`MIGRATION_PATH_MISSING`). The chain
 * parameter exists so the drill can exercise a historical migration without
 * publishing a new format; production callers use the empty default.
 */
export function applyConfigMigrations(
  document: Record<string, unknown>,
  fromVersion: number,
  currentVersion: number,
  chain: MigrationChain<Record<string, unknown>> = configMigrationChain,
): Record<string, unknown> {
  return chain.migrate(document, fromVersion, currentVersion);
}
