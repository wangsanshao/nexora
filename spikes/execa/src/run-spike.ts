import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { execa } from "execa";

function hasBooleanProperty(error: unknown, property: string): boolean {
  return typeof error === "object" && error !== null && Reflect.get(error, property) === true;
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
    if (code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (isProcessRunning(pid) && Date.now() < deadline) {
    await delay(20);
  }
  assert.equal(isProcessRunning(pid), false, `Descendant process ${pid} did not exit during cleanup`);
}

const specialArguments = ["argument with spaces", "$HOME; echo injected", "你好世界"];
const structured = await execa(process.execPath, [
  "-e",
  "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
  ...specialArguments,
]);
assert.deepEqual(JSON.parse(structured.stdout), specialArguments);

const stdoutChunks: string[] = [];
const stderrChunks: string[] = [];
const streaming = execa(
  process.execPath,
  [
    "-e",
    "process.stdout.write('out-1|');process.stderr.write('err-1|');process.stdin.once('data',()=>{process.stdout.write('out-2');process.stderr.write('err-2')})",
  ],
  { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
);
const firstStdout = new Promise<void>((resolve) => {
  streaming.stdout?.once("data", (chunk: Buffer) => {
    stdoutChunks.push(chunk.toString());
    resolve();
  });
});
const firstStderr = new Promise<void>((resolve) => {
  streaming.stderr?.once("data", (chunk: Buffer) => {
    stderrChunks.push(chunk.toString());
    resolve();
  });
});
await Promise.all([firstStdout, firstStderr]);
assert.equal(stdoutChunks.join(""), "out-1|");
assert.equal(stderrChunks.join(""), "err-1|");
streaming.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk.toString()));
streaming.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk.toString()));
streaming.stdin?.end("continue");
const streamed = await streaming;
assert.equal(streamed.stdout, "out-1|out-2");
assert.equal(streamed.stderr, "err-1|err-2");
assert.equal(stdoutChunks.join(""), streamed.stdout);
assert.equal(stderrChunks.join(""), streamed.stderr);

await assert.rejects(
  execa(process.execPath, ["-e", "setTimeout(()=>{}, 10_000)"], { timeout: 50 }),
  (error: unknown) => hasBooleanProperty(error, "timedOut"),
);

const controller = new AbortController();
const canceled = execa(process.execPath, ["-e", "setTimeout(()=>{}, 10_000)"], {
  cancelSignal: controller.signal,
});
controller.abort();
await assert.rejects(canceled, (error: unknown) => hasBooleanProperty(error, "isCanceled"));

const temporaryRoot = await mkdtemp(path.join(tmpdir(), "nexora-execa-spike-"));
try {
  const executablePath = path.join(
    temporaryRoot,
    process.platform === "win32" ? "probe.cmd" : "probe.sh",
  );
  if (process.platform === "win32") {
    await writeFile(
      executablePath,
      "@echo off\r\nnode -e \"process.stdout.write(JSON.stringify(process.argv.slice(1)))\" %*\r\n",
    );
  } else {
    await writeFile(
      executablePath,
      "#!/bin/sh\nnode -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' \"$@\"\n",
    );
    await chmod(executablePath, 0o700);
  }
  const platformArguments = ["space value", "amp&value", "caret^value", "percent%value", "你好"];
  const platformScript = await execa(executablePath, platformArguments);
  assert.deepEqual(JSON.parse(platformScript.stdout), platformArguments);

  const rawShell = await execa(process.platform === "win32" ? "echo shell-ok" : "printf shell-ok", {
    shell: true,
  });
  assert.equal(rawShell.stdout, "shell-ok");

  const markerPath = path.join(temporaryRoot, "descendant-marker.txt");
  const readyPath = path.join(temporaryRoot, "descendant-ready.txt");
  const descendantPath = path.join(temporaryRoot, "descendant.mjs");
  const parentPath = path.join(temporaryRoot, "parent.mjs");
  await writeFile(
    descendantPath,
    `import {writeFile} from 'node:fs/promises';await writeFile(${JSON.stringify(readyPath)},'ready');setTimeout(async()=>{await writeFile(${JSON.stringify(markerPath)},'alive')},200);setInterval(()=>{},1000);`,
  );
  await writeFile(
    parentPath,
    `import {spawn} from 'node:child_process';import {existsSync} from 'node:fs';const child=spawn(process.execPath,[${JSON.stringify(descendantPath)}],{stdio:'ignore'});const deadline=Date.now()+5000;const timer=setInterval(()=>{if(existsSync(${JSON.stringify(readyPath)})){clearInterval(timer);process.stdout.write(String(child.pid))}else if(Date.now()>deadline){clearInterval(timer);process.stderr.write('descendant readiness timeout');process.exit(1)}},10);setInterval(()=>{},1000);`,
  );

  const treeController = new AbortController();
  const parent = execa(process.execPath, [parentPath], {
    cancelSignal: treeController.signal,
    stdout: "pipe",
  });
  let descendantPid: number | undefined;
  let descendantSurvivedCancellation = false;
  try {
    descendantPid = await new Promise<number>((resolve, reject) => {
      parent.stdout?.once("data", (chunk: Buffer) => resolve(Number.parseInt(chunk.toString(), 10)));
      void parent.catch(reject);
    });
    assert(Number.isSafeInteger(descendantPid) && descendantPid > 0, "Parent returned an invalid descendant PID");
    treeController.abort();
    await assert.rejects(parent, (error: unknown) => hasBooleanProperty(error, "isCanceled"));
    await delay(300);

    try {
      descendantSurvivedCancellation = (await readFile(markerPath, "utf8")) === "alive";
    } catch (error) {
      const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
      if (code !== "ENOENT") {
        throw error;
      }
    }
  } finally {
    if (!treeController.signal.aborted) {
      treeController.abort();
    }
    await parent.catch(() => undefined);
    if (descendantPid !== undefined) {
      try {
        process.kill(descendantPid, "SIGTERM");
      } catch (error) {
        const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
        if (code !== "ESRCH") {
          throw error;
        }
      }
      await waitForProcessExit(descendantPid);
    }
  }

  console.log(JSON.stringify({
    node: process.version,
    platform: process.platform,
    structuredArgv: true,
    streamedStdout: stdoutChunks.length > 1,
    streamedStderr: stderrChunks.length > 1,
    timeout: true,
    abortSignal: true,
    platformScript: path.extname(executablePath),
    rawShell: true,
    descendantSurvivedCancellation,
  }, null, 2));
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
