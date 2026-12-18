import { describe, expect, it } from "vitest";

import { MigrationChain, MigrationError } from "../../../src/application/migration/migration-chain.js";

/**
 * A structured document whose shape changes across versions: v1 carries
 * `label`, v2 renames it to `name`, v3 prefixes the value. Using a plain
 * record mirrors how config documents are handled — a version migration can
 * change the field vocabulary, so no single concrete interface survives it.
 */
type TestDocument = Record<string, unknown>;

const chain = new MigrationChain<TestDocument>()
  .add({
    from: 1,
    to: 2,
    // v1 -> v2: `label` is renamed to `name`.
    migrate: ({ label, ...rest }) => ({ ...rest, schemaVersion: 2, name: label }),
    rollback: ({ name, ...rest }) => ({ ...rest, schemaVersion: 1, label: name }),
  })
  .add({
    from: 2,
    to: 3,
    // v2 -> v3: the value gains a prefix; the inverse strips it exactly.
    migrate: ({ name, ...rest }) => ({ ...rest, schemaVersion: 3, name: `v3:${name}` }),
    rollback: ({ name, ...rest }) => ({ ...rest, schemaVersion: 2, name: (name as string).slice(3) }),
  });

describe("migration chain", () => {
  it("applies consecutive forward steps in memory", () => {
    const v1 = { schemaVersion: 1, label: "model" };
    expect(chain.migrate(v1, 1, 3)).toEqual({ schemaVersion: 3, name: "v3:model" });
  });

  it("treats from === to as the identity", () => {
    const v2 = { schemaVersion: 2, name: "model" };
    expect(chain.migrate(v2, 2, 2)).toBe(v2);
    expect(chain.rollback(v2, 2, 2)).toBe(v2);
  });

  it("walks back to an intermediate version, not only to the root", () => {
    const v3 = { schemaVersion: 3, name: "v3:model" };
    expect(chain.rollback(v3, 3, 2)).toEqual({ schemaVersion: 2, name: "model" });
  });

  it("round-trips a full migrate then rollback without altering the document", () => {
    const v1 = { schemaVersion: 1, label: "roundtrip" };
    const migrated = chain.migrate(v1, 1, 3);
    expect(chain.rollback(migrated, 3, 1)).toEqual(v1);
    // The original is untouched: steps build new documents.
    expect(v1).toEqual({ schemaVersion: 1, label: "roundtrip" });
  });

  it("does not mutate the input document across a forward walk", () => {
    const v1 = { schemaVersion: 1, label: "immutable" };
    const snapshot = structuredClone(v1);
    chain.migrate(v1, 1, 3);
    expect(v1).toEqual(snapshot);
  });

  it("fails closed with MIGRATION_PATH_MISSING when a forward edge is absent", () => {
    const sparse = new MigrationChain<TestDocument>().add({
      from: 1,
      to: 2,
      migrate: (doc) => ({ ...doc, schemaVersion: 2 }),
      rollback: (doc) => ({ ...doc, schemaVersion: 1 }),
    });
    try {
      sparse.migrate({ schemaVersion: 1, label: "x" }, 1, 3);
      expect.fail("a missing edge must be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).code).toBe("MIGRATION_PATH_MISSING");
      expect((error as MigrationError).fromVersion).toBe(1);
      expect((error as MigrationError).toVersion).toBe(3);
      expect((error as MigrationError).message).toContain("2 to 3");
    }
  });

  it("fails closed with MIGRATION_PATH_MISSING when a rollback edge is absent", () => {
    const sparse = new MigrationChain<TestDocument>().add({
      from: 2,
      to: 3,
      migrate: (doc) => ({ ...doc, schemaVersion: 3 }),
      rollback: (doc) => ({ ...doc, schemaVersion: 2 }),
    });
    try {
      sparse.rollback({ schemaVersion: 3, label: "x" }, 3, 1);
      expect.fail("a missing edge must be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(MigrationError);
      expect((error as MigrationError).code).toBe("MIGRATION_PATH_MISSING");
      expect((error as MigrationError).message).toContain("1 to 2");
    }
  });

  it("rejects a backward direction on migrate and a forward direction on rollback", () => {
    const doc = { schemaVersion: 2, label: "x" };
    try {
      chain.migrate(doc, 3, 1);
      expect.fail("wrong direction must be rejected");
    } catch (error) {
      expect((error as MigrationError).code).toBe("MIGRATION_DIRECTION_INVALID");
    }
    try {
      chain.rollback(doc, 1, 3);
      expect.fail("wrong direction must be rejected");
    } catch (error) {
      expect((error as MigrationError).code).toBe("MIGRATION_DIRECTION_INVALID");
    }
  });

  it("rejects non-positive versions", () => {
    const doc = { schemaVersion: 1, label: "x" };
    for (const [from, to] of [[0, 1], [1, 0], [-1, 1], [1, -1]] as const) {
      expect(() => chain.migrate(doc, from, to)).toThrowError(MigrationError);
    }
  });

  it("rejects an invalid or duplicate step at registration time", () => {
    expect(() => new MigrationChain<TestDocument>().add({
      from: 1,
      to: 3,
      migrate: (doc) => doc,
      rollback: (doc) => doc,
    })).toThrowError(MigrationError);

    const duplicate = new MigrationChain<TestDocument>()
      .add({ from: 1, to: 2, migrate: (doc) => doc, rollback: (doc) => doc });
    expect(() => duplicate.add({ from: 1, to: 2, migrate: (doc) => doc, rollback: (doc) => doc }))
      .toThrowError(MigrationError);
  });
});
