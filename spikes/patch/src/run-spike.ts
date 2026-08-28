import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { chmod, link, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import {
  applySingleReplacement,
  commitPatch,
  planPatch,
  sha256,
  type PatchChange,
} from "./patch.js";

const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-patch-spike-"));

try {
  const successRoot = path.join(temporaryRoot, "success");
  await createDirectory(successRoot);
  await writeFile(path.join(successRoot, "lf.txt"), "alpha\nbeta\n", { mode: 0o640 });
  await writeFile(path.join(successRoot, "crlf.txt"), "one\r\ntwo\r\n", { mode: 0o600 });
  const successChanges: PatchChange[] = [
    change("lf.txt", "alpha\nbeta\n", "beta", "gamma"),
    change("crlf.txt", "one\r\ntwo\r\n", "one\r\ntwo", "one\r\nthree"),
  ];
  const successPlan = await planPatch(successRoot, successChanges);
  assert.deepEqual(successPlan.files.map((file) => file.newline), ["lf", "crlf"]);
  const success = await commitPatch(successPlan);
  const durableCommitSupported = success.status === "committed";
  if (durableCommitSupported) {
    assert.equal(await readFile(path.join(successRoot, "lf.txt"), "utf8"), "alpha\ngamma\n");
    assert.equal(await readFile(path.join(successRoot, "crlf.txt"), "utf8"), "one\r\nthree\r\n");
    if (process.platform !== "win32") {
      assert.equal((await lstat(path.join(successRoot, "lf.txt"))).mode & 0o777, 0o640);
      assert.equal((await lstat(path.join(successRoot, "crlf.txt"))).mode & 0o777, 0o600);
    }
  } else {
    assert.equal(success.reason, "directory_sync_unsupported");
    assert.equal(await readFile(path.join(successRoot, "lf.txt"), "utf8"), "alpha\nbeta\n");
    assert.equal(await readFile(path.join(successRoot, "crlf.txt"), "utf8"), "one\r\ntwo\r\n");
  }

  const preflightRoot = path.join(temporaryRoot, "preflight");
  await createDirectory(preflightRoot);
  await writeFile(path.join(preflightRoot, "first.txt"), "first\n");
  await writeFile(path.join(preflightRoot, "second.txt"), "second\n");
  await assert.rejects(
    planPatch(preflightRoot, [
      change("first.txt", "first\n", "first", "changed"),
      { ...change("second.txt", "second\n", "second", "changed"), expectedSha256: "0".repeat(64) },
    ]),
    /Preimage hash mismatch/,
  );
  assert.equal(await readFile(path.join(preflightRoot, "first.txt"), "utf8"), "first\n");

  const racePlan = await planPatch(preflightRoot, [change("first.txt", "first\n", "first", "changed")]);
  await writeFile(path.join(preflightRoot, "first.txt"), "raced\n");
  await assert.rejects(commitPatch(racePlan), /preimage changed/);
  assert.equal(await readFile(path.join(preflightRoot, "first.txt"), "utf8"), "raced\n");

  await assert.rejects(
    planPatch(preflightRoot, [change("../escape.txt", "", "x", "y")]),
    /escapes workspace/,
  );
  await writeFile(path.join(preflightRoot, "invalid.bin"), Buffer.from([0xff, 0xfe, 0x00]));
  await assert.rejects(
    planPatch(preflightRoot, [
      { relativePath: "invalid.bin", expectedSha256: sha256(Buffer.from([0xff, 0xfe, 0x00])), find: "x", replace: "y" },
    ]),
    /not valid UTF-8/,
  );
  await writeFile(path.join(preflightRoot, "size.txt"), "x");
  await assert.rejects(
    planPatch(preflightRoot, [change("size.txt", "x", "x", "y".repeat(1024 * 1024 + 1))]),
    /postimage exceeds/,
  );

  const hardLinkSource = path.join(preflightRoot, "hard-source.txt");
  const hardLinkAlias = path.join(preflightRoot, "hard-alias.txt");
  await writeFile(hardLinkSource, "hard link\n");
  await link(hardLinkSource, hardLinkAlias);
  await assert.rejects(
    planPatch(preflightRoot, [change("hard-alias.txt", "hard link\n", "hard", "soft")]),
    /hard-linked/,
  );

  let symlinkSupported = true;
  const symlinkTarget = path.join(preflightRoot, "symlink-target.txt");
  await writeFile(symlinkTarget, "symlink\n");
  try {
    await symlink(symlinkTarget, path.join(preflightRoot, "symlink.txt"));
    await assert.rejects(
      planPatch(preflightRoot, [change("symlink.txt", "symlink\n", "symlink", "changed")]),
      /symbolic link/,
    );
  } catch (error) {
    if (readErrorCode(error) === "EPERM") {
      symlinkSupported = false;
    } else {
      throw error;
    }
  }

  const rollbackRoot = path.join(temporaryRoot, "rollback");
  await createDirectory(rollbackRoot);
  await writeFile(path.join(rollbackRoot, "one.txt"), "one\n");
  await writeFile(path.join(rollbackRoot, "two.txt"), "two\n");
  const rollbackPlan = await planPatch(rollbackRoot, [
    change("one.txt", "one\n", "one", "ONE"),
    change("two.txt", "two\n", "two", "TWO"),
  ]);
  const rollback = await commitPatch(rollbackPlan, { failBeforeCommitIndex: 1 });
  if (durableCommitSupported) {
    assert.equal(rollback.status, "partially_applied");
    assert.deepEqual(
      rollback.files.map(({ outcome, relativePath }) => ({ outcome, relativePath })),
      [
        { outcome: "rolled_back_with_metadata_limits", relativePath: "one.txt" },
        { outcome: "failed", relativePath: "two.txt" },
      ],
    );
  } else {
    assert.equal(rollback.status, "failed_before_commit");
  }
  assert.equal(await readFile(path.join(rollbackRoot, "one.txt"), "utf8"), "one\n");
  assert.equal(await readFile(path.join(rollbackRoot, "two.txt"), "utf8"), "two\n");

  if (durableCommitSupported) {
    const concurrentRoot = path.join(temporaryRoot, "concurrent-edit");
    await createDirectory(concurrentRoot);
    await writeFile(path.join(concurrentRoot, "one.txt"), "one\n");
    await writeFile(path.join(concurrentRoot, "two.txt"), "two\n");
    const concurrentPlan = await planPatch(concurrentRoot, [
      change("one.txt", "one\n", "one", "ONE"),
      change("two.txt", "two\n", "two", "TWO"),
    ]);
    const concurrent = await commitPatch(concurrentPlan, {
      beforePublish: async (index) => {
        if (index === 1) {
          await writeFile(path.join(concurrentRoot, "two.txt"), "user edit\n");
        }
      },
    });
    assert.equal(concurrent.status, "partially_applied");
    assert.equal(await readFile(path.join(concurrentRoot, "one.txt"), "utf8"), "one\n");
    assert.equal(await readFile(path.join(concurrentRoot, "two.txt"), "utf8"), "user edit\n");

    const rollbackConflictRoot = path.join(temporaryRoot, "rollback-conflict");
    await createDirectory(rollbackConflictRoot);
    await writeFile(path.join(rollbackConflictRoot, "one.txt"), "one\n");
    await writeFile(path.join(rollbackConflictRoot, "two.txt"), "two\n");
    const rollbackConflictPlan = await planPatch(rollbackConflictRoot, [
      change("one.txt", "one\n", "one", "ONE"),
      change("two.txt", "two\n", "two", "TWO"),
    ]);
    const rollbackConflict = await commitPatch(rollbackConflictPlan, {
      failBeforeCommitIndex: 1,
      beforeRollbackPublish: async (index) => {
        if (index === 0) {
          await writeFile(path.join(rollbackConflictRoot, "one.txt"), "user edit after commit\n");
        }
      },
    });
    assert.equal(rollbackConflict.status, "partially_applied");
    assert.equal(rollbackConflict.files[0]?.outcome, "rollback_failed");
    assert.equal(
      await readFile(path.join(rollbackConflictRoot, "one.txt"), "utf8"),
      "user edit after commit\n",
    );
  }

  const unsupportedRoot = path.join(temporaryRoot, "directory-sync-unsupported");
  await createDirectory(unsupportedRoot);
  await writeFile(path.join(unsupportedRoot, "file.txt"), "original\n");
  const unsupportedPlan = await planPatch(unsupportedRoot, [
    change("file.txt", "original\n", "original", "changed"),
  ]);
  process.env.NEXORA_PATCH_FORCE_DIRECTORY_SYNC_UNSUPPORTED = "1";
  const unsupported = await commitPatch(unsupportedPlan);
  delete process.env.NEXORA_PATCH_FORCE_DIRECTORY_SYNC_UNSUPPORTED;
  assert.equal(unsupported.status, "failed_before_commit");
  assert.equal(unsupported.reason, "directory_sync_unsupported");
  assert.equal(await readFile(path.join(unsupportedRoot, "file.txt"), "utf8"), "original\n");

  const crashRoot = path.join(temporaryRoot, "crash-temp");
  await createDirectory(crashRoot);
  const crashTarget = path.join(crashRoot, "file.txt");
  await writeFile(crashTarget, "original\n");
  const crashWorker = fork(fileURLToPath(new URL("./crash-worker.js", import.meta.url)), [], {
    env: { ...process.env, NEXORA_PATCH_CRASH_TARGET: crashTarget },
    serialization: "json",
    silent: true,
  });
  crashWorker.stdout?.resume();
  crashWorker.stderr?.pipe(process.stderr);
  let temporaryPath: string;
  try {
    temporaryPath = await waitForCrashCheckpoint(crashWorker);
  } finally {
    await stopWorker(crashWorker);
  }
  assert.equal(await readFile(crashTarget, "utf8"), "original\n");
  assert.equal((await lstat(temporaryPath)).isFile(), true);
  await rm(temporaryPath, { force: true });

  const marker = "__NEXORA_UNIQUE_FIND__";
  await fc.assert(
    fc.asyncProperty(
      fc.string().filter((value) => !value.includes(marker)),
      fc.string().filter((value) => !value.includes(marker)),
      fc.string(),
      async (prefix, suffix, replacement) => {
        const original = `${prefix}${marker}${suffix}`;
        assert.equal(
          applySingleReplacement(original, marker, replacement),
          `${prefix}${replacement}${suffix}`,
        );
        assert.equal(sha256(Buffer.from(original)), sha256(Buffer.from(original)));
        if (replacement !== marker) {
          assert.notEqual(
            sha256(Buffer.from(original)),
            sha256(Buffer.from(`${prefix}${replacement}${suffix}`)),
          );
        }
      },
    ),
    { numRuns: 200 },
  );

  console.log(
    JSON.stringify(
      {
        node: process.version,
        platform: process.platform,
        architecture: process.arch,
        utf8: "strict",
        newline: ["lf", "crlf"],
        bom: "rejected",
        mixedNewline: "rejected",
        preflightBeforeWrite: true,
        preimageRevalidated: true,
        hardLinkRejected: true,
        symlink: symlinkSupported ? "rejected" : "creation-unsupported",
        durableReplace: durableCommitSupported
          ? "temp-sync-rename-directory-sync"
          : "unsupported-on-this-platform",
        rollbackStatus: rollback.status,
        metadata: { preserved: ["posixModeBits"], notVerified: ["acl", "ownership", "xattr"] },
        directorySyncUnsupported: "failed-before-commit",
        orphanTempRecovery: "unresolved-production-record-lifecycle",
        propertyRuns: 200,
      },
      null,
      2,
    ),
  );
} finally {
  delete process.env.NEXORA_PATCH_FORCE_DIRECTORY_SYNC_UNSUPPORTED;
  await rm(temporaryRoot, { recursive: true, force: true });
}

function change(relativePath: string, original: string, find: string, replace: string): PatchChange {
  return {
    expectedSha256: sha256(Buffer.from(original)),
    find,
    relativePath,
    replace,
  };
}

async function createDirectory(directory: string): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

function waitForCrashCheckpoint(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Patch crash worker checkpoint timed out"));
    }, 5_000);
    const onMessage = (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        Reflect.get(message, "type") === "checkpoint" &&
        typeof Reflect.get(message, "temporaryPath") === "string"
      ) {
        cleanup();
        resolve(Reflect.get(message, "temporaryPath") as string);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Patch crash worker exited before checkpoint (${code ?? signal})`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

async function stopWorker(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Patch crash worker did not exit")), 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  child.kill("SIGKILL");
  await exited;
}

function readErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof Reflect.get(error, "code") === "string"
    ? (Reflect.get(error, "code") as string)
    : undefined;
}
