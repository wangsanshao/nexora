import { parseStateDirArgs, writeReport, type CommandIo } from "./shared.js";

/**
 * Read-only view of the effective configuration.
 *
 * JSONC layering, origin tracking and project trust belong to stage 6
 * (ADR-0016); until then the only source is built-in defaults, which the report
 * states explicitly so consumers do not infer file-backed configuration.
 */
export async function runConfigCommand(args: readonly string[], io: CommandIo, cwd: string): Promise<number> {
  const parsed = parseStateDirArgs(args);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  writeReport(io, {
    type: "config",
    source: "defaults",
    stateDir: parsed.stateRoot,
    workspaceRoot: cwd,
    configRevision: "config-1",
    modelName: "scripted-chat",
    configFileLayering: "unavailable",
  });
  return 0;
}
