import { writeReport, type CommandIo } from "./shared.js";

/**
 * Credential status probe.
 *
 * Reports only *whether* a supported environment variable is set. It never
 * reads, prints or hashes the value, and keychain storage is not implemented
 * yet (stage 6, ADR-0017).
 */
export async function runAuthCommand(args: readonly string[], io: CommandIo): Promise<number> {
  const subject = args[0] ?? "status";
  if (subject !== "status") {
    io.stderr.write(`Unknown auth command: ${subject}\n`);
    return 2;
  }
  for (const arg of args.slice(1)) {
    if (arg !== "--json") {
      io.stderr.write(`Unknown option: ${arg}\n`);
      return 2;
    }
  }
  const envNames = ["OPENAI_API_KEY"] as const;
  const configured = envNames.filter((name) => (process.env[name]?.trim().length ?? 0) > 0);
  writeReport(io, {
    type: "auth",
    provider: "openai",
    credential: configured.length > 0 ? "env" : "missing",
    envNames: [...envNames],
    keychain: "unavailable",
  });
  return 0;
}
