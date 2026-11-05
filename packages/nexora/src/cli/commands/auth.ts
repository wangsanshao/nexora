import { writeReport, type CommandIo } from "./shared.js";
import { SafeCredentialProvider } from "../../adapters/credentials/safe-credential-provider.js";
import { KeychainCredentialSource } from "../../adapters/credentials/keychain-credential-source.js";
import { credentialEnvName, type CredentialRef } from "../../ports/credential-provider.js";

export interface AuthProviderEntry {
  readonly provider: CredentialRef;
  /** Environment variable this provider reads, when configuration names one. */
  readonly env?: string;
}

/**
 * Credential status per provider.
 *
 * Local status only: no remote validation, no secret values, and the keychain
 * is probed through `status()` which never reads the item.
 */
export async function runAuthCommand(
  args: readonly string[],
  io: CommandIo,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  providers: readonly AuthProviderEntry[] = [{ provider: "openai" }],
): Promise<number> {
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

  const entries = providers.length === 0 ? [{ provider: "openai" as const }] : providers;
  const envNames: Record<string, string> = {};
  for (const entry of entries) {
    envNames[entry.provider] = entry.env ?? credentialEnvName(entry.provider);
  }
  const source = new SafeCredentialProvider({
    env: environment,
    envNames,
    fallback: new KeychainCredentialSource({ env: environment }),
  });
  const report = entries.map((entry) => {
    const status = source.status(entry.provider);
    return {
      provider: entry.provider,
      // `env` keeps the short form the CLI has always reported.
      credential: status.status === "available"
        ? (status.source === "environment" ? "env" : status.source)
        : status.status,
      status: status.status,
      envName: envNames[entry.provider],
      keychain: status.keychain,
    };
  });

  if (report.length === 1) {
    writeReport(io, { type: "auth", ...report[0]!, envNames: [report[0]!.envName] });
    return 0;
  }
  writeReport(io, { type: "auth", providers: report });
  return 0;
}
