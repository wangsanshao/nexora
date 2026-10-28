import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NodePatchTempRegistry, syncPatchDirectory } from "../../../src/adapters/tools/node-patch-temp-registry.js";
import { WorkspacePathResolver } from "../../../src/adapters/tools/workspace-path-resolver.js";

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), "nexora-patch-record-"));
  writeFileSync(path.join(root, "a.txt"), "before\n");
  return root;
}
function digest(text: string) { return `sha256:${createHash("sha256").update(text).digest("hex")}`; }
function preimage(root: string) { return new WorkspacePathResolver({ workspaceRoot: root, maxFileBytes: 1024 }).snapshotPatchPreimage("a.txt"); }

function crashAt(root: string, operationId: string, window: string) {
  const source = new URL("../../../src/adapters/tools/node-patch-temp-registry.ts", import.meta.url).href;
  const resolver = new URL("../../../src/adapters/tools/workspace-path-resolver.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", `
    import { registerHooks } from 'node:module';
    import { existsSync, renameSync } from 'node:fs';
    import { fileURLToPath } from 'node:url';
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.js') && context.parentURL) {
        const ts = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
        if (existsSync(fileURLToPath(ts))) return nextResolve(ts.href, context);
      }
      return nextResolve(specifier, context);
    }});
    const { NodePatchTempRegistry, syncPatchDirectory } = await import(${JSON.stringify(source)});
    const { WorkspacePathResolver } = await import(${JSON.stringify(resolver)});
    const root = ${JSON.stringify(root)};
    const window = ${JSON.stringify(window)};
    const exit = (name) => { if (name === window) process.exit(91); };
    const registry = new NodePatchTempRegistry(root, 1024, {
      beforeRecordRename(record) { if (record.phase === 'reserved') exit('record-temp'); },
      afterReservation() { exit('reserved'); },
      beforeIdentityRecord() { exit('temp-unrecorded'); },
      afterIdentityRecord() { exit('temp-recorded'); },
      afterPublish() { exit('published'); },
    });
    const preimage = new WorkspacePathResolver({workspaceRoot: root, maxFileBytes: 1024}).snapshotPatchPreimage('a.txt');
    let record = registry.reserve(preimage, ${JSON.stringify(digest("after\n"))}, ${JSON.stringify(operationId)});
    record = registry.writeTemp(record, Buffer.from('after\\n'));
    registry.assertPublishable(record);
    renameSync(record.temporaryPath, record.targetPath);
    syncPatchDirectory(root);
    registry.afterPublish(record);
    registry.clear(record);
  `], { encoding: "utf8" });
  expect(child.status, child.stderr).toBe(91);
}

describe("NodePatchTempRegistry", () => {
  it.each([
    ["record-temp", "already_recovered"],
    ["reserved", "reservation_removed"],
    ["temp-unrecorded", "orphan_removed"],
    ["temp-recorded", "orphan_removed"],
    ["published", "published_confirmed"],
  ])("recovers the %s process-crash window idempotently", (window, outcome) => {
    const root = workspace();
    const operationId = randomUUID();
    crashAt(root, operationId, window!);
    const registry = new NodePatchTempRegistry(root, 1024);
    expect(registry.recover(operationId)).toBe(outcome);
    expect(registry.recover(operationId)).toBe("already_recovered");
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe(window === "published" ? "after\n" : "before\n");
    expect(readdirSync(path.join(root, ".nexora-patch-registry"))).toEqual([]);
  });

  it("rejects same-content replacement inodes without deleting user files", () => {
    const root = workspace();
    const registry = new NodePatchTempRegistry(root, 1024);
    let record = registry.reserve(preimage(root), digest("after\n"));
    record = registry.writeTemp(record, Buffer.from("after\n"));
    registry.assertPublishable(record);
    renameSync(record.temporaryPath, record.targetPath);
    syncPatchDirectory(root);
    const replacement = path.join(root, "user-replacement");
    writeFileSync(replacement, "after\n");
    renameSync(replacement, record.targetPath);
    expect(() => registry.recover(record.operationId)).toThrow("identity changed");
    expect(readFileSync(record.targetPath, "utf8")).toBe("after\n");
    expect(registry.read(record.operationId)).toBeDefined();
  });

  it("rejects changed orphan metadata and leaves it untouched", () => {
    const root = workspace();
    const registry = new NodePatchTempRegistry(root, 1024);
    const record = registry.writeTemp(registry.reserve(preimage(root), digest("after\n")), Buffer.from("after\n"));
    chmodSync(record.temporaryPath, 0o600);
    expect(() => registry.recover(record.operationId)).toThrow("metadata");
    expect(existsSync(record.temporaryPath)).toBe(true);
  });

  it("requires private registry records, strict operation IDs and bounded record bytes", () => {
    const root = workspace();
    const registry = new NodePatchTempRegistry(root, 1024);
    const record = registry.reserve(preimage(root), digest("after\n"));
    const recordPath = path.join(root, ".nexora-patch-registry", `${record.operationId}.json`);
    expect(statSync(recordPath).mode & 0o777).toBe(0o600);
    expect(() => registry.read("../../a.txt")).toThrow("operation ID");
    chmodSync(recordPath, 0o644);
    expect(() => registry.read(record.operationId)).toThrow("private");
    chmodSync(recordPath, 0o600);
    writeFileSync(recordPath, "x".repeat(16 * 1024 + 1));
    expect(() => registry.read(record.operationId)).toThrow("byte limit");
  });

  it("rejects broad prefix files and caps registry enumeration", () => {
    const root = workspace();
    const registry = new NodePatchTempRegistry(root, 1024);
    const record = registry.reserve(preimage(root), digest("after\n"));
    const userFile = path.join(root, `.nexora-patch-a.txt.${record.operationId}.tmp.user`);
    writeFileSync(userFile, "user");
    expect(registry.recover(record.operationId)).toBe("reservation_removed");
    expect(existsSync(userFile)).toBe(true);
    const directory = path.join(root, ".nexora-patch-registry");
    for (let index = 0; index < 257; index++) writeFileSync(path.join(directory, `user-${index}`), "user");
    expect(() => registry.recover(randomUUID())).toThrow("entry cap");
  });

  it("does not create its registry during planning/construction", () => {
    const root = workspace();
    new NodePatchTempRegistry(root, 1024);
    expect(existsSync(path.join(root, ".nexora-patch-registry"))).toBe(false);
  });
});
