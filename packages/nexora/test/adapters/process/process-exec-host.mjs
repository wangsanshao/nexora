import { readFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const execaUrl = pathToFileURL(require.resolve("execa")).href;
function compile(url, replacements = []) {
  let source = stripTypeScriptTypes(readFileSync(url, "utf8"), { mode: "strip" })
    .replace(/from ["']execa["']/g, `from ${JSON.stringify(execaUrl)}`);
  for (const [before, after] of replacements) source = source.replace(before, after);
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}
const terminator = compile(new URL("../../../src/adapters/process/process-tree-terminator.ts", import.meta.url));
const backendUrl = compile(new URL("../../../src/adapters/process/execa-process-exec-backend.ts", import.meta.url), [
  ['"./process-tree-terminator.js"', JSON.stringify(terminator)],
]);
const { ExecaProcessExecBackend } = await import(backendUrl);
const result = await new ExecaProcessExecBackend().execute({
  program: process.argv[2] === "missing" ? `${process.cwd()}/missing-binary` : process.execPath,
  argv: ["-e", "console.log('child-done')"],
  cwd: process.cwd(), timeoutMs: 500,
  output: { maxStdoutBytes: 1024, maxStderrBytes: 1024 },
  signal: new AbortController().signal,
});
console.log(JSON.stringify(result));
// Deliberately do not call process.exit(): leaked timers, listeners, or subprocess
// handles must prevent the host from naturally exiting and fail its parent test.
