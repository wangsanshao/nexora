import { protocolSchemas, type ProtocolSchemaName } from "../../protocol/schema/index.js";
import type { CommandIo } from "./shared.js";

const aliases: Readonly<Record<string, ProtocolSchemaName | "all">> = Object.freeze({
  jsonl: "jsonl/v1",
  "jsonl/v1": "jsonl/v1",
  all: "all",
});

/** Prints the frozen public protocol contracts; nothing here is interactive. */
export async function runProtocolCommand(args: readonly string[], io: CommandIo): Promise<number> {
  if (args[0] !== "schema") {
    io.stderr.write("protocol_unknown_command\n");
    return 2;
  }
  if (args.length > 2) {
    io.stderr.write("protocol_schema_invalid_arguments\n");
    return 2;
  }
  const requested = aliases[args[1] ?? "all"];
  if (requested === undefined) {
    io.stderr.write("protocol_schema_unknown\n");
    return 2;
  }
  const payload = requested === "all" ? protocolSchemas : { [requested]: protocolSchemas[requested] };
  io.stdout.write(`${JSON.stringify(payload)}\n`);
  return 0;
}
