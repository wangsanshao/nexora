/**
 * A minimal, in-memory migration chain for versioned documents (config,
 * journal manifest, SQLite projection, …).
 *
 * The chain registers one step per adjacent version bump (`from` → `to` with
 * `to === from + 1`) and applies them forward or backward without ever
 * touching disk. Documents are never mutated by the chain itself: each step
 * receives the document and returns the next one, so a step that needs to
 * transform an object must build a new object. Failures are always
 * `MigrationError` with a stable, human-readable `code` — a missing step and a
 * direction mismatch are distinguishable, and neither carries document content.
 */

export type MigrationErrorCode =
  | "MIGRATION_CHAIN_INVALID"
  | "MIGRATION_PATH_MISSING"
  | "MIGRATION_DIRECTION_INVALID";

export interface MigrationStep<TDocument> {
  /** The version this step migrates from. Must be a positive integer. */
  readonly from: number;
  /** The version this step migrates to. Must equal `from + 1`. */
  readonly to: number;
  /** Applies the forward transformation. Must return a new document, not mutate the input. */
  readonly migrate: (document: TDocument) => TDocument;
  /** Applies the inverse transformation. Must return a new document, not mutate the input. */
  readonly rollback: (document: TDocument) => TDocument;
}

export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  /** The version a failed forward/backward walk started from. */
  readonly fromVersion: number;
  /** The version the walk failed to reach. */
  readonly toVersion: number;

  constructor(
    code: MigrationErrorCode,
    message: string,
    fromVersion: number,
    toVersion: number,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "MigrationError";
    this.code = code;
    this.fromVersion = fromVersion;
    this.toVersion = toVersion;
  }
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

export class MigrationChain<TDocument> {
  readonly #steps = new Map<number, MigrationStep<TDocument>>();

  /**
   * Registers one adjacent step. `from` must be a positive integer and `to`
   * must be `from + 1`. Registering a second step for the same `from` is a
   * chain error rather than a silent replacement: two steps that both claim to
   * produce the same version can not both be right.
   */
  add(step: MigrationStep<TDocument>): this {
    if (!isPositiveInteger(step.from) || !isPositiveInteger(step.to) || step.to !== step.from + 1) {
      throw new MigrationError(
        "MIGRATION_CHAIN_INVALID",
        `Migration step versions must be adjacent positive integers; received ${step.from} -> ${step.to}`,
        step.from,
        step.to,
      );
    }
    if (this.#steps.has(step.from)) {
      throw new MigrationError(
        "MIGRATION_CHAIN_INVALID",
        `A migration step from version ${step.from} is already registered`,
        step.from,
        step.to,
      );
    }
    this.#steps.set(step.from, step);
    return this;
  }

  /** Number of registered steps. */
  get size(): number {
    return this.#steps.size;
  }

  /**
   * Applies forward migrations from `from` to `to` in memory and returns the
   * migrated document. `from === to` is the identity. A gap in the chain is
   * fail-closed: it reports `MIGRATION_PATH_MISSING` naming the exact missing
   * edge instead of silently returning a partially migrated document.
   */
  migrate(document: TDocument, from: number, to: number): TDocument {
    this.#assertVersions(from, to);
    if (from > to) {
      throw new MigrationError(
        "MIGRATION_DIRECTION_INVALID",
        `Forward migration requires from <= to; received ${from} -> ${to}`,
        from,
        to,
      );
    }
    let current = document;
    for (let version = from; version < to; version += 1) {
      const step = this.#steps.get(version);
      if (step === undefined) {
        throw new MigrationError(
          "MIGRATION_PATH_MISSING",
          `No migration step from version ${version} to ${version + 1}`,
          from,
          to,
        );
      }
      current = step.migrate(current);
    }
    return current;
  }

  /**
   * Applies the inverse of each step in reverse order, walking from `from`
   * down to `to` in memory. `from === to` is the identity. A missing edge is
   * fail-closed the same way `migrate` is.
   */
  rollback(document: TDocument, from: number, to: number): TDocument {
    this.#assertVersions(from, to);
    if (from < to) {
      throw new MigrationError(
        "MIGRATION_DIRECTION_INVALID",
        `Rollback requires from >= to; received ${from} -> ${to}`,
        from,
        to,
      );
    }
    let current = document;
    for (let version = from; version > to; version -= 1) {
      const step = this.#steps.get(version - 1);
      if (step === undefined) {
        throw new MigrationError(
          "MIGRATION_PATH_MISSING",
          `No migration step from version ${version - 1} to ${version}`,
          from,
          to,
        );
      }
      current = step.rollback(current);
    }
    return current;
  }

  #assertVersions(from: number, to: number): void {
    if (!isPositiveInteger(from) || !isPositiveInteger(to)) {
      throw new MigrationError(
        "MIGRATION_DIRECTION_INVALID",
        `Migration versions must be positive integers; received ${from} -> ${to}`,
        from,
        to,
      );
    }
  }
}
