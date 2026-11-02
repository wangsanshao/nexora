/**
 * Restores the executable bit on node-pty's `spawn-helper`.
 *
 * pnpm installs the shipped prebuild with mode 0644 and node-pty's own
 * postinstall only moves the Windows conpty.dll, so `posix_spawnp` fails with
 * "posix_spawnp failed" on macOS until the helper is executable. The script is
 * idempotent, a no-op on Windows, and is also called from the PTY spike and
 * test setup so a stale `node_modules` does not break them.
 */
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

if (process.platform !== "win32") {
  const require = createRequire(import.meta.url);
  const packageRoot = findPackageRoot(require);
  if (packageRoot !== null) {
    const candidates = [
      path.join(packageRoot, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
      path.join(packageRoot, "build", "Release", "spawn-helper"),
    ];
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      const mode = statSync(candidate).mode & 0o777;
      if ((mode & 0o111) === 0) chmodSync(candidate, mode | 0o755);
    }
  }
}

function findPackageRoot(require) {
  for (const specifier of ["node-pty", "node-pty/package.json"]) {
    try {
      const resolved = require.resolve(specifier);
      return resolved.endsWith("package.json") ? path.dirname(resolved) : path.dirname(path.dirname(resolved));
    } catch {
      // Try the next specifier; node-pty may block deep resolution.
    }
  }
  return null;
}
