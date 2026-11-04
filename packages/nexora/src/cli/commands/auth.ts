import { writeReport, type CommandIo } from "./shared.js";
import { SafeCredentialProvider } from "../../adapters/credentials/safe-credential-provider.js";

/**
 * Credential status probe.
 *
 * Uses the same local status as CredentialProvider without querying a remote
 * service or printing credential values. OS keychain remains unavailable.
 */
export async function runAuthCommand(args: readonly string[], io: CommandIo, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<number> {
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
  const status = new SafeCredentialProvider({ env: environment }).status("openai");
  writeReport(io, {
    type: "auth",
    provider: "openai",
    credential: status.status === "available" ? "env" : status.status,
    status: status.status,
    envNames: [...envNames],
    keychain: status.keychain,
  });
  return 0;
}
