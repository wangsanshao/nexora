import assert from "node:assert/strict";

import OpenAI from "openai";

import { startFakeSseServer, type SseScenario } from "./fake-sse-server.js";
import {
  IncompleteResponseError,
  ProviderProtocolError,
  ProviderStreamError,
  sampleFixture,
  type NormalizedResponse,
} from "./normalize-stream.js";

function clientFor(baseURL: string): OpenAI {
  return new OpenAI({
    apiKey: "local-fixture-key",
    baseURL,
    maxRetries: 0,
  });
}

async function withScenario<T>(scenario: SseScenario, run: (client: OpenAI) => Promise<T>) {
  const server = await startFakeSseServer([scenario]);
  try {
    return { result: await run(clientFor(server.baseURL)), requests: server.requests };
  } finally {
    await server.close();
  }
}

async function sampleAndExecute(
  client: OpenAI,
  execute: (toolCall: NormalizedResponse["toolCalls"][number]) => void,
): Promise<NormalizedResponse> {
  const response = await sampleFixture(client);
  for (const toolCall of response.toolCalls) {
    execute(toolCall);
  }
  return response;
}

let sequence = 0;
const event = (type: string, fields: Record<string, unknown> = {}) => ({
  type,
  sequence_number: sequence++,
  ...fields,
});

const completedResponse = {
  id: "resp-local",
  object: "response",
  status: "completed",
  model: "gpt-5",
  output: [],
  usage: {
    input_tokens: 12,
    output_tokens: 8,
    total_tokens: 20,
  },
};

const happy = await withScenario(
  {
    requestId: "req-local-happy",
    events: [
      event("response.created", { response: { id: "resp-local", status: "in_progress" } }),
      event("response.output_text.delta", {
        content_index: 0,
        delta: "Hello ",
        item_id: "message-1",
        logprobs: [],
        output_index: 0,
      }),
      event("response.output_text.delta", {
        content_index: 0,
        delta: "world",
        item_id: "message-1",
        logprobs: [],
        output_index: 0,
      }),
      event("response.reasoning_summary_text.delta", {
        delta: "Checked safely.",
        item_id: "reasoning-1",
        output_index: 1,
        summary_index: 0,
      }),
      event("response.output_item.added", {
        output_index: 1,
        item: { type: "reasoning", id: "reasoning-1", encrypted_content: null },
      }),
      event("response.output_item.done", {
        output_index: 1,
        item: { type: "reasoning", id: "reasoning-1", encrypted_content: "opaque-local-fixture" },
      }),
      event("response.output_item.added", {
        output_index: 2,
        item: { type: "function_call", id: "item-a", call_id: "call-a", name: "read_file", arguments: "" },
      }),
      event("response.output_item.added", {
        output_index: 3,
        item: { type: "function_call", id: "item-b", call_id: "call-b", name: "list_files", arguments: "" },
      }),
      event("response.function_call_arguments.delta", {
        delta: "{\"path\":",
        item_id: "item-a",
        output_index: 2,
      }),
      event("response.function_call_arguments.delta", {
        delta: "\"README.md\"}",
        item_id: "item-a",
        output_index: 2,
      }),
      event("response.function_call_arguments.delta", {
        delta: "{\"path\":\".\"}",
        item_id: "item-b",
        output_index: 3,
      }),
      event("response.output_item.done", {
        output_index: 2,
        item: {
          type: "function_call",
          id: "item-a",
          call_id: "call-a",
          name: "read_file",
          arguments: "{\"path\":\"README.md\"}",
        },
      }),
      event("response.output_item.done", {
        output_index: 3,
        item: {
          type: "function_call",
          id: "item-b",
          call_id: "call-b",
          name: "list_files",
          arguments: "{\"path\":\".\"}",
        },
      }),
      event("response.future_event", { opaque: "ignored" }),
      event("response.completed", { response: completedResponse }),
    ],
  },
  sampleFixture,
);

assert.deepEqual(happy.result, {
  completed: true,
  requestId: "req-local-happy",
  text: "Hello world",
  reasoningSummary: "Checked safely.",
  providerOpaqueState: [{ itemId: "reasoning-1", encryptedContent: "opaque-local-fixture" }],
  structuredOutput: undefined,
  toolCalls: [
    { callId: "call-a", itemId: "item-a", name: "read_file", arguments: "{\"path\":\"README.md\"}" },
    { callId: "call-b", itemId: "item-b", name: "list_files", arguments: "{\"path\":\".\"}" },
  ],
  unknownEventCount: 1,
  usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
});
assert.equal(happy.requests.length, 1);
assert.equal(happy.requests[0]?.authorization, "Bearer local-fixture-key");
assert.equal(happy.requests[0]?.method, "POST");
assert.equal(happy.requests[0]?.url, "/v1/responses");
assert.equal(happy.requests[0]?.body.input, "local fixture");
assert.equal(happy.requests[0]?.body.model, "gpt-5");
assert.equal(happy.requests[0]?.body.stream, true);
assert.equal(happy.requests[0]?.body.parallel_tool_calls, true);
assert.equal(Array.isArray(happy.requests[0]?.body.tools), true);
assert.equal((happy.requests[0]?.body.tools as unknown[]).length, 2);

const structured = await withScenario(
  {
    events: [
      event("response.output_text.delta", {
        content_index: 0,
        delta: "{\"status\":\"ok\"}",
        item_id: "message-structured",
        logprobs: [],
        output_index: 0,
      }),
      event("response.output_text.done", {
        content_index: 0,
        item_id: "message-structured",
        output_index: 0,
        text: "{\"status\":\"ok\"}",
      }),
      event("response.completed", { response: completedResponse }),
    ],
  },
  (client) => sampleFixture(client, { structuredOutput: true }),
);
assert.deepEqual(structured.result.structuredOutput, { status: "ok" });
const structuredText = structured.requests[0]?.body.text as Record<string, unknown>;
const structuredFormat = structuredText.format as Record<string, unknown>;
assert.equal(structuredFormat.type, "json_schema");
assert.equal(structuredFormat.strict, true);

const partial = await startFakeSseServer([
  {
    events: [
      event("response.output_item.added", {
        output_index: 0,
        item: { type: "function_call", id: "partial-item", call_id: "partial-call", name: "exec", arguments: "" },
      }),
      event("response.function_call_arguments.delta", {
        delta: "{\"command\":\"danger",
        item_id: "partial-item",
        output_index: 0,
      }),
    ],
  },
]);
let executedToolCalls = 0;
try {
  await assert.rejects(
    sampleAndExecute(clientFor(partial.baseURL), () => {
      executedToolCalls += 1;
    }),
    (error: unknown) => error instanceof IncompleteResponseError && error.pendingToolCallCount === 1,
  );
  assert.equal(executedToolCalls, 0, "Partial response reached the tool executor");
} finally {
  await partial.close();
}

const prematureCompleted = await startFakeSseServer([
  {
    events: [
      event("response.output_item.added", {
        output_index: 0,
        item: { type: "function_call", id: "unfinished-item", call_id: "unfinished-call", name: "exec", arguments: "" },
      }),
      event("response.function_call_arguments.delta", {
        delta: "{\"command\":\"danger",
        item_id: "unfinished-item",
        output_index: 0,
      }),
      event("response.completed", { response: completedResponse }),
    ],
  },
]);
let prematureExecutions = 0;
try {
  await assert.rejects(
    sampleAndExecute(clientFor(prematureCompleted.baseURL), () => {
      prematureExecutions += 1;
    }),
    (error: unknown) => error instanceof IncompleteResponseError && error.pendingToolCallCount === 1,
  );
  assert.equal(prematureExecutions, 0, "A tool without output_item.done reached the executor");
} finally {
  await prematureCompleted.close();
}

const duplicateItem = await startFakeSseServer([
  {
    events: [
      event("response.output_item.added", {
        output_index: 0,
        item: { type: "function_call", id: "duplicate-item", call_id: "safe-call", name: "read_file", arguments: "" },
      }),
      event("response.output_item.done", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "duplicate-item",
          call_id: "safe-call",
          name: "read_file",
          arguments: "{\"path\":\"README.md\"}",
        },
      }),
      event("response.output_item.added", {
        output_index: 1,
        item: { type: "function_call", id: "duplicate-item", call_id: "unsafe-call", name: "exec", arguments: "" },
      }),
      event("response.completed", { response: completedResponse }),
    ],
  },
]);
let duplicateExecutions = 0;
try {
  await assert.rejects(
    sampleAndExecute(clientFor(duplicateItem.baseURL), () => {
      duplicateExecutions += 1;
    }),
    (error: unknown) => error instanceof ProviderProtocolError,
  );
  assert.equal(duplicateExecutions, 0, "Duplicate tool item ID reached the executor");
} finally {
  await duplicateItem.close();
}

const eventAfterCompleted = await startFakeSseServer([
  {
    events: [
      event("response.output_item.added", {
        output_index: 0,
        item: { type: "function_call", id: "late-item", call_id: "late-call", name: "exec", arguments: "" },
      }),
      event("response.completed", { response: completedResponse }),
      event("response.output_item.done", {
        output_index: 0,
        item: {
          type: "function_call",
          id: "late-item",
          call_id: "late-call",
          name: "exec",
          arguments: "{\"command\":\"danger\"}",
        },
      }),
    ],
  },
]);
let lateExecutions = 0;
try {
  await assert.rejects(
    sampleAndExecute(clientFor(eventAfterCompleted.baseURL), () => {
      lateExecutions += 1;
    }),
    (error: unknown) => error instanceof ProviderProtocolError,
  );
  assert.equal(lateExecutions, 0, "An event after response.completed reached the executor");
} finally {
  await eventAfterCompleted.close();
}

for (const eventType of ["response.failed", "response.incomplete", "error"] as const) {
  await assert.rejects(
    withScenario({ events: [event(eventType, { response: { id: "resp-failed", status: "failed" } })] }, (client) =>
      sampleFixture(client),
    ),
    (error: unknown) => error instanceof ProviderStreamError && error.eventType === eventType,
  );
}

for (const status of [429, 500]) {
  await assert.rejects(
    withScenario({ status }, (client) => sampleFixture(client)),
    (error: unknown) => error instanceof OpenAI.APIError && error.status === status,
  );
}

const abortServer = await startFakeSseServer([{ delayBeforeResponseMs: 5_000, events: [] }]);
try {
  const controller = new AbortController();
  const request = sampleFixture(clientFor(abortServer.baseURL), { signal: controller.signal });
  setTimeout(() => controller.abort(), 25);
  await assert.rejects(request, (error: unknown) => error instanceof OpenAI.APIUserAbortError);
} finally {
  await abortServer.close();
}

console.log(JSON.stringify({
  node: process.version,
  platform: process.platform,
  happy: {
    requestId: happy.result.requestId,
    text: happy.result.text,
    reasoningSummary: happy.result.reasoningSummary,
    opaqueStateItems: happy.result.providerOpaqueState.length,
    toolCalls: happy.result.toolCalls.length,
    usage: happy.result.usage,
    unknownEventCount: happy.result.unknownEventCount,
  },
  partialToolCallsExecutable: false,
  structuredOutput: structured.result.structuredOutput,
  streamTerminalErrors: ["response.failed", "response.incomplete", "error"],
  errorStatuses: [429, 500],
  abort: true,
  network: "loopback-only",
}, null, 2));
