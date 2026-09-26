import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import type { ActivityRef, CommandId, CorrelationId, ModelItemId, ThreadId, TurnId } from "../../domain/model.js";
import { commandId, modelItemId } from "../../domain/model.js";
import type { IdSource } from "../../ports/id-source.js";
import type { CommittedCommandResult } from "../actor/thread-actor.js";
import type { ThreadCommandSubmission } from "../actor/thread-command.js";
import type { NormalizedToolCall } from "../agent/model-response-normalizer.js";
import type { ToolDefinition, ToolRouterSnapshot } from "./tool-registry.js";

export interface ToolSchedulerCommandSink {
  submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult>;
}

export interface DeterministicToolSchedulerOptions {
  readonly actor: ToolSchedulerCommandSink;
  readonly router: ToolRouterSnapshot;
  readonly ids: {
    readonly commandIds: IdSource;
    readonly modelItemIds: IdSource;
  };
}

export interface ExecuteToolCallsInput {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly calls: readonly NormalizedToolCall[];
  readonly correlationId: CorrelationId;
  readonly causationId?: ActivityRef | null;
  readonly signal: AbortSignal;
}

interface PreparedCall {
  readonly call: NormalizedToolCall;
  readonly definition: ToolDefinition | null;
  readonly parsedInput: unknown;
  readonly validationFailure: string | null;
}

export class DeterministicToolScheduler {
  readonly #actor: ToolSchedulerCommandSink;
  readonly #router: ToolRouterSnapshot;
  readonly #ids: DeterministicToolSchedulerOptions["ids"];

  constructor(options: DeterministicToolSchedulerOptions) {
    this.#actor = options.actor;
    this.#router = options.router;
    this.#ids = options.ids;
  }

  async executeToolCalls(input: ExecuteToolCallsInput): Promise<void> {
    const calls = [...input.calls].sort((left, right) => left.callIndex - right.callIndex);
    let index = 0;
    while (index < calls.length) {
      input.signal.throwIfAborted();
      const prepared = prepareCall(calls[index]!, this.#router);
      if (!prepared.definition || prepared.validationFailure) {
        await this.#appendTerminalOutput(input, prepared, syntheticFailureOutput(prepared));
        index += 1;
        continue;
      }

      const batch: PreparedCall[] = [prepared];
      index += 1;
      if (prepared.definition.concurrency === "parallel-safe") {
        while (index < calls.length) {
          const next = prepareCall(calls[index]!, this.#router);
          if (!next.definition || next.validationFailure || next.definition.concurrency !== "parallel-safe") {
            break;
          }
          batch.push(next);
          index += 1;
        }
      }

      for (const item of batch) {
        await this.#appendExecutionStarted(input, item);
      }

      const results = await Promise.all(batch.map((item) => runPreparedTool(item, input.signal)));
      for (const [resultIndex, result] of results.entries()) {
        await this.#appendTerminalOutput(input, batch[resultIndex]!, result);
      }
    }
  }

  async #appendExecutionStarted(input: ExecuteToolCallsInput, item: PreparedCall): Promise<void> {
    input.signal.throwIfAborted();
    await this.#actor.submit({
      commandId: nextCommandId(this.#ids.commandIds),
      causationId: input.causationId ?? null,
      correlationId: input.correlationId,
      command: {
        type: "toolExecution.start",
        turnId: input.turnId,
        stepId: item.call.stepId,
        callId: item.call.callId,
        callIndex: item.call.callIndex,
        name: item.call.name,
        toolRevision: item.definition!.revision,
        argumentsHash: item.call.argumentsHash,
      },
    });
  }

  async #appendTerminalOutput(
    input: ExecuteToolCallsInput,
    item: PreparedCall,
    result: { readonly status: "cancelled" | "error" | "ok" | "unknown_tool"; readonly output: unknown },
  ): Promise<void> {
    const output = result.output as Parameters<typeof hashCanonicalJson>[0];
    await this.#actor.submit({
      commandId: nextCommandId(this.#ids.commandIds),
      causationId: input.causationId ?? null,
      correlationId: input.correlationId,
      command: {
        type: "modelItem.append",
        item: {
          itemType: "tool_output",
          itemId: nextModelItemId(this.#ids.modelItemIds),
          threadId: input.threadId,
          turnId: input.turnId,
          stepId: item.call.stepId,
          callId: item.call.callId,
          callIndex: item.call.callIndex,
          status: result.status,
          output,
          outputHash: hashCanonicalJson(output),
        },
      },
    });
  }
}

function prepareCall(call: NormalizedToolCall, router: ToolRouterSnapshot): PreparedCall {
  const definition = router.resolve(call.name);
  if (!definition) {
    return { call, definition: null, parsedInput: null, validationFailure: "unknown_tool" };
  }
  try {
    return { call, definition, parsedInput: definition.input.parse(JSON.parse(call.argumentsJson)), validationFailure: null };
  } catch {
    return { call, definition, parsedInput: null, validationFailure: "tool_input_invalid" };
  }
}

function syntheticFailureOutput(item: PreparedCall): { readonly status: "error" | "unknown_tool"; readonly output: unknown } {
  if (!item.definition) {
    return { status: "unknown_tool", output: { error: { code: "unknown_tool", name: item.call.name } } };
  }
  return { status: "error", output: { error: { code: item.validationFailure ?? "tool_input_invalid" } } };
}

async function runPreparedTool(
  item: PreparedCall,
  signal: AbortSignal,
): Promise<{ readonly status: "cancelled" | "error" | "ok"; readonly output: unknown }> {
  if (signal.aborted) {
    return { status: "cancelled", output: { error: { code: "cancelled" } } };
  }
  try {
    return { status: "ok", output: await item.definition!.execute(item.parsedInput, { signal }) };
  } catch (error) {
    if (signal.aborted) {
      return { status: "cancelled", output: { error: { code: "cancelled" } } };
    }
    return {
      status: "error",
      output: { error: { code: "tool_failed", message: error instanceof Error ? error.message : "Tool failed" } },
    };
  }
}

function nextCommandId(source: IdSource): CommandId {
  return commandId(source.next());
}

function nextModelItemId(source: IdSource): ModelItemId {
  return modelItemId(source.next());
}
