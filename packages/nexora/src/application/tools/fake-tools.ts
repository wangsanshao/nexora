import type { JsonValue } from "../../domain/json-value.js";
import { ObjectStringFieldContract, type ToolDefinition, type ToolInputContract } from "./tool-registry.js";

export interface FakeReadFileOptions {
  readonly files: ReadonlyMap<string, string> | Record<string, string>;
}

export function createFakeReadFileTool(options: FakeReadFileOptions): ToolDefinition<{ readonly path: string }> {
  const files = options.files instanceof Map ? new Map(options.files) : new Map(Object.entries(options.files));
  return {
    name: "read_file",
    description: "Read a file from the in-memory workspace",
    revision: "fake-read-file:v1",
    input: pathContract(),
    concurrency: "parallel-safe",
    sideEffect: "none",
    async execute(input, { signal }): Promise<JsonValue> {
      signal.throwIfAborted();
      const content = files.get(input.path);
      if (content === undefined) {
        return { error: { code: "not_found", path: input.path } };
      }
      return { content };
    },
  };
}

function stringFieldsContract<T extends Record<string, string>>(
  required: readonly (keyof T & string)[],
): ToolInputContract<T> {
  const contract = new ObjectStringFieldContract(required);
  return {
    schema: contract.schema,
    parse(input: unknown): T {
      return contract.parse(input) as T;
    },
  };
}

function pathContract(): ToolInputContract<{ readonly path: string }> {
  return stringFieldsContract<{ readonly path: string }>(["path"]);
}

function textContract(): ToolInputContract<{ readonly text: string }> {
  return stringFieldsContract<{ readonly text: string }>(["text"]);
}

export function createFakeEchoTool(): ToolDefinition<{ readonly text: string }> {
  return {
    name: "fake_echo",
    description: "Echo text through an in-memory fake tool",
    revision: "fake-echo:v1",
    input: textContract(),
    concurrency: "parallel-safe",
    sideEffect: "none",
    async execute(input, { signal }): Promise<JsonValue> {
      signal.throwIfAborted();
      return { text: input.text };
    },
  };
}
