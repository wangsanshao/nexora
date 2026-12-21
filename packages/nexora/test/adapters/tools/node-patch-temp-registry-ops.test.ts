import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { NodePatchTempRegistry } from "../../../src/adapters/tools/node-patch-temp-registry.js";
import { WorkspacePathResolver } from "../../../src/adapters/tools/workspace-path-resolver.js";

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-patch-ops-"));
  writeFileSync(path.join(root, "a.txt"), "before\n");
  return root;
}
function digest(text: string) { return `sha256:${createHash("sha256").update(text).digest("hex")}`; }
function preimage(root: string) { return new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 1024 }).snapshotPatchPreimage("a.txt"); }

describe.runIf(process.platform !== "win32")("NodePatchTempRegistry extended operations", () => {
  it("publishes and recovers create temp and published windows", () => {
    const root = workspace();
    const registry = new NodePatchTempRegistry(root, 1024);
    const operationId = randomUUID();
    let record = registry.reserveCreate("new.txt", digest("after\n"), operationId);
    record = registry.writeTemp(record, Buffer.from("after\n"));
    expect(registry.assertPublishable(record)).toEqual(record.temporaryIdentity);
    expect(registry.recover(operationId)).toBe("orphan_removed");
    expect(existsSync(path.join(root, "new.txt"))).toBe(false);
    expect(readdirSync(path.join(root, ".nexora-patch-registry"))).toEqual([]);

    const publishId = randomUUID();
    let published = registry.reserveCreate("new.txt", digest("after\n"), publishId);
    published = registry.writeTemp(published, Buffer.from("after\n"));
    renameSync(published.temporaryPath, published.targetPath);
    expect(registry.recover(publishId)).toBe("published_confirmed");
    expect(readFileSync(path.join(root, "new.txt"), "utf8")).toBe("after\n");
    expect(readdirSync(path.join(root, ".nexora-patch-registry"))).toEqual([]);
  });

  it("publishes and recovers delete backup before and after unlink", () => {
    const root = workspace();
    const registry = new NodePatchTempRegistry(root, 1024);
    const pendingId = randomUUID();
    let pending = registry.reserveDelete(preimage(root), pendingId);
    pending = registry.writeTemp(pending, Buffer.from("before\n"));
    expect(registry.assertPublishable(pending)).toEqual(pending.temporaryIdentity);
    expect(registry.recover(pendingId)).toBe("orphan_removed");
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("before\n");
    expect(readdirSync(path.join(root, ".nexora-patch-registry"))).toEqual([]);

    const publishedId = randomUUID();
    let published = registry.reserveDelete(preimage(root), publishedId);
    published = registry.writeTemp(published, Buffer.from("before\n"));
    unlinkSync(path.join(root, "a.txt"));
    expect(registry.recover(publishedId)).toBe("published_confirmed");
    expect(existsSync(path.join(root, "a.txt"))).toBe(false);
    expect(readdirSync(path.join(root, ".nexora-patch-registry"))).toEqual([]);
  });

  it("publishes and recovers move reservation and published windows", () => {
    const root = workspace();
    const registry = new NodePatchTempRegistry(root, 1024);
    const pendingId = randomUUID();
    const pending = registry.reserveMove(preimage(root), "b.txt", pendingId);
    expect(registry.recover(pendingId)).toBe("reservation_removed");
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("before\n");
    expect(readdirSync(path.join(root, ".nexora-patch-registry"))).toEqual([]);

    const publishedId = randomUUID();
    const published = registry.reserveMove(preimage(root), "b.txt", publishedId);
    renameSync(published.targetPath, published.destinationPath!);
    expect(registry.recover(publishedId)).toBe("published_confirmed");
    expect(existsSync(path.join(root, "a.txt"))).toBe(false);
    expect(readFileSync(path.join(root, "b.txt"), "utf8")).toBe("before\n");
    expect(readdirSync(path.join(root, ".nexora-patch-registry"))).toEqual([]);
  });
});
