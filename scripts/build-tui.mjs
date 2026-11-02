import { build } from "esbuild";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Bundles the Ink/React surface into a single ESM file.
 *
 * The published package keeps an empty dependency set (ADR-0026, verify-pack
 * runs an offline install), so the TUI runtime is vendored at build time instead
 * of resolved from `node_modules` at run time. The bundle overwrites the
 * `dist/tui/app.js` emitted by tsc; `app.d.ts` is left untouched.
 */
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..");
const packageRoot = path.join(repositoryRoot, "packages", "nexora");
const entry = path.join(packageRoot, "src", "tui", "app.tsx");
const output = path.join(packageRoot, "dist", "tui", "app.js");

await rm(output, { force: true });
const result = await build({
  entryPoints: [entry],
  outfile: output,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  jsx: "automatic",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
  define: { "process.env.NODE_ENV": '"production"' },
  // `react-devtools-core` is an opt-in optional dependency that ink only loads
  // in DEV mode after `import.meta.resolve` succeeds; a no-op stub keeps the
  // bundle self-contained for the zero-dependency package.
  external: ["node:*"],
  alias: { "react-devtools-core": path.join(scriptDirectory, "stubs", "react-devtools-core.mjs") },
  // Some bundled CommonJS dependencies call `require('assert')` at load time;
  // an ESM bundle needs a module-scoped require for those.
  banner: { js: "import { createRequire as __nexoraCreateRequire } from 'node:module'; const require = __nexoraCreateRequire(import.meta.url);" },
  metafile: true,
});

const bytes = Object.values(result.metafile.outputs)[0]?.bytes ?? 0;
const module = await import(pathToFileURL(output).href);
if (typeof module.renderTui !== "function" || typeof module.TuiApp !== "function") {
  throw new Error("TUI bundle does not export renderTui/TuiApp");
}
console.log(`TUI bundle: ${path.relative(repositoryRoot, output)} (${(bytes / 1024).toFixed(0)} KiB)`);
