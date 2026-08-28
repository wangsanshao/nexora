export interface CliIo {
  stdout: {
    write(text: string): unknown;
  };
  stderr: {
    write(text: string): unknown;
  };
}

const HELP_TEXT = `Nexora Code

Usage:
  nexora [options]

Options:
  -h, --help      Show help
  -v, --version   Show version
`;

export function runCli(args: readonly string[], io: CliIo, version: string): number {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }

  if (args.includes("--version") || args.includes("-v")) {
    io.stdout.write(`${version}\n`);
    return 0;
  }

  io.stderr.write(`Unknown argument: ${args[0]}\nRun 'nexora --help' for usage.\n`);
  return 2;
}
