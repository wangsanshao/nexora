import { DeterministicIdSource } from "@nexora-codeworks/testkit";
import { describe, expect, it } from "vitest";

import { DeterministicToolScheduler } from "../../../src/application/tools/deterministic-tool-scheduler.js";
import { createFakeReadFileTool } from "../../../src/application/tools/fake-tools.js";
import { ToolRegistry, type ToolDefinition } from "../../../src/application/tools/tool-registry.js";
import { hashCanonicalJson } from "../../../src/domain/canonical-hash.js";
import { correlationId, samplingStepId, threadId, toolCallId, turnId } from "../../../src/domain/model.js";
import type { CommittedCommandResult } from "../../../src/application/actor/thread-actor.js";
import type { ThreadCommandSubmission } from "../../../src/application/actor/thread-command.js";
import type { NormalizedToolCall } from "../../../src/application/agent/model-response-normalizer.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
const CORRELATION_ID = correlationId("correlation-1");

class RecordingSink {
  readonly submissions: ThreadCommandSubmission[] = [];
  handlerStarted = 0;
  failOnSubmissionType: string | null = null;

  async submit(submission: ThreadCommandSubmission): Promise<CommittedCommandResult> {
    if (submission.command.type === this.failOnSubmissionType) {
      throw new Error("append failed");
    }
    this.submissions.push(submission);
    return {
      status: "committed",
      commandId: submission.commandId,
      recordId: `record-${this.submissions.length}` as CommittedCommandResult["recordId"],
      recordSequence: this.submissions.length,
      activitySequence: this.submissions.length,
    };
  }
}

function call(index: number, name = "read_file"): NormalizedToolCall {
  const path = `${index}.txt`;
  return {
    callId: toolCallId(`call-${index}`),
    itemId: `tool-call-${index}` as NormalizedToolCall["itemId"],
    stepId: STEP_ID,
    callIndex: index,
    name,
    argumentsJson: JSON.stringify({ path }),
    argumentsHash: hashCanonicalJson({ path }),
    providerItemId: `provider-item-${index}`,
    providerCallId: `provider-call-${index}`,
    providerOutputIndex: index,
  };
}

function scheduler(sink: RecordingSink, tools: readonly ToolDefinition[]) {
  const registry = new ToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  return new DeterministicToolScheduler({
    actor: sink,
    router: registry.snapshot(),
    ids: {
      commandIds: new DeterministicIdSource("command", 1),
      modelItemIds: new DeterministicIdSource("model", 1),
    },
  });
}

describe("DeterministicToolScheduler", () => {
  it("commits executionStarted before handler and commits outputs in callIndex order", async () => {
    const sink = new RecordingSink();
    const tool = createFakeReadFileTool({ files: { "0.txt": "zero", "1.txt": "one" } });
    const observed: string[] = [];
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...tool,
      async execute(input, context) {
        observed.push(sink.submissions.at(-1)?.command.type ?? "none");
        return tool.execute(input, context);
      },
    };

    await scheduler(sink, [wrapped]).executeToolCalls({
      threadId: THREAD_ID,
      turnId: TURN_ID,
      calls: [call(1), call(0)],
      correlationId: CORRELATION_ID,
      signal: new AbortController().signal,
    });

    expect(observed).toEqual(["toolExecution.start", "toolExecution.start"]);
    expect(sink.submissions.map(({ command }) => command.type)).toEqual([
      "toolExecution.start",
      "toolExecution.start",
      "modelItem.append",
      "modelItem.append",
    ]);
    expect(
      sink.submissions
        .filter(({ command }) => command.type === "modelItem.append")
        .map(({ command }) =>
          command.type === "modelItem.append" && command.item.itemType === "tool_output"
            ? command.item.callIndex
            : -1,
        ),
    ).toEqual([0, 1]);
  });

  it("writes unknown tool output without running a handler", async () => {
    const sink = new RecordingSink();

    await scheduler(sink, []).executeToolCalls({
      threadId: THREAD_ID,
      turnId: TURN_ID,
      calls: [call(0, "missing_tool")],
      correlationId: CORRELATION_ID,
      signal: new AbortController().signal,
    });

    expect(sink.submissions).toHaveLength(1);
    expect(sink.submissions[0]?.command).toMatchObject({
      type: "modelItem.append",
      item: { itemType: "tool_output", status: "unknown_tool" },
    });
  });

  it("does not start handlers when executionStarted append fails", async () => {
    const sink = new RecordingSink();
    sink.failOnSubmissionType = "toolExecution.start";
    const tool = createFakeReadFileTool({ files: { "0.txt": "zero" } });
    const wrapped: ToolDefinition<{ readonly path: string }> = {
      ...tool,
      async execute(input, context) {
        sink.handlerStarted += 1;
        return tool.execute(input, context);
      },
    };

    await expect(
      scheduler(sink, [wrapped]).executeToolCalls({
        threadId: THREAD_ID,
        turnId: TURN_ID,
        calls: [call(0)],
        correlationId: CORRELATION_ID,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("append failed");
    expect(sink.handlerStarted).toBe(0);
  });
});
