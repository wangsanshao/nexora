import type OpenAI from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";

export interface NormalizedResponse {
  completed: true;
  requestId: string | null;
  text: string;
  reasoningSummary: string;
  providerOpaqueState: readonly {
    itemId: string;
    encryptedContent: string;
  }[];
  structuredOutput: unknown;
  toolCalls: readonly {
    callId: string;
    itemId: string;
    name: string;
    arguments: string;
  }[];
  unknownEventCount: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

export class IncompleteResponseError extends Error {
  constructor(readonly pendingToolCallCount: number) {
    super("Response did not complete every pending tool item");
    this.name = "IncompleteResponseError";
  }
}

export class ProviderProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderProtocolError";
  }
}

export class ProviderStreamError extends Error {
  constructor(readonly eventType: "error" | "response.failed" | "response.incomplete") {
    super(`Provider stream terminated with ${eventType}`);
    this.name = "ProviderStreamError";
  }
}

interface PendingToolCall {
  arguments: string;
  callId: string;
  itemId: string;
  name: string;
}

interface SampleOptions {
  signal?: AbortSignal;
  structuredOutput?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Expected an object event");
  }
  return value as Record<string, unknown>;
}

function readNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${key} must be a non-negative safe integer`);
  }
  return value;
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new TypeError(`${key} must be a string`);
  }
  return value;
}

function addCompletedItem(
  event: Record<string, unknown>,
  toolCalls: Map<string, PendingToolCall>,
  completedToolItemIds: Set<string>,
  providerOpaqueState: Map<string, string>,
): void {
  const item = asRecord(event.item);
  if (item.type === "function_call") {
    const itemId = readString(item, "id");
    if (completedToolItemIds.has(itemId)) {
      throw new ProviderProtocolError(`Tool item ${itemId} completed more than once`);
    }
    toolCalls.set(itemId, {
      arguments: readString(item, "arguments"),
      callId: readString(item, "call_id"),
      itemId,
      name: readString(item, "name"),
    });
    completedToolItemIds.add(itemId);
  } else if (item.type === "reasoning" && typeof item.encrypted_content === "string") {
    providerOpaqueState.set(readString(item, "id"), item.encrypted_content);
  }
}

export async function sampleFixture(
  client: OpenAI,
  options: SampleOptions = {},
): Promise<NormalizedResponse> {
  const body = {
    input: "local fixture",
    model: "gpt-5",
    parallel_tool_calls: true,
    stream: true,
    ...(options.structuredOutput
      ? {
          text: {
            format: {
              name: "fixture_output",
              schema: {
                type: "object",
                properties: { status: { type: "string" } },
                required: ["status"],
                additionalProperties: false,
              },
              strict: true,
              type: "json_schema" as const,
            },
          },
        }
      : {}),
    tools: [
        {
          type: "function",
          name: "read_file",
          description: "Read a local fixture file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
            additionalProperties: false,
          },
          strict: true,
        },
        {
          type: "function",
          name: "list_files",
          description: "List local fixture files",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
            additionalProperties: false,
          },
          strict: true,
        },
    ],
  } satisfies ResponseCreateParamsStreaming;
  const request = client.responses.create(
    body,
    options.signal ? { signal: options.signal } : undefined,
  );
  const { data: stream, request_id: requestId } = await request.withResponse();
  const toolCalls = new Map<string, PendingToolCall>();
  const completedToolItemIds = new Set<string>();
  const providerOpaqueState = new Map<string, string>();
  let completedResponse: Record<string, unknown> | undefined;
  let terminalEventType: string | undefined;
  let reasoningSummary = "";
  let text = "";
  let unknownEventCount = 0;

  for await (const rawEvent of stream) {
    const event = asRecord(rawEvent);
    const type = readString(event, "type");
    if (terminalEventType) {
      throw new ProviderProtocolError(`Received ${type} after terminal event ${terminalEventType}`);
    }

    switch (type) {
      case "response.created":
      case "response.in_progress":
      case "response.content_part.added":
      case "response.content_part.done":
      case "response.output_text.done":
      case "response.reasoning_summary_text.done":
      case "response.function_call_arguments.done":
        break;
      case "response.output_text.delta":
        text += readString(event, "delta");
        break;
      case "response.reasoning_summary_text.delta":
        reasoningSummary += readString(event, "delta");
        break;
      case "response.output_item.added": {
        const item = asRecord(event.item);
        if (item.type === "function_call") {
          const itemId = readString(item, "id");
          if (toolCalls.has(itemId) || completedToolItemIds.has(itemId)) {
            throw new ProviderProtocolError(`Tool item ${itemId} was added more than once`);
          }
          toolCalls.set(itemId, {
            arguments: typeof item.arguments === "string" ? item.arguments : "",
            callId: readString(item, "call_id"),
            itemId,
            name: readString(item, "name"),
          });
        }
        break;
      }
      case "response.output_item.done":
        addCompletedItem(event, toolCalls, completedToolItemIds, providerOpaqueState);
        break;
      case "response.function_call_arguments.delta": {
        const itemId = readString(event, "item_id");
        const call = toolCalls.get(itemId);
        if (!call) {
          throw new ProviderProtocolError(`Received arguments for unknown tool item ${itemId}`);
        }
        if (completedToolItemIds.has(itemId)) {
          throw new ProviderProtocolError(`Received arguments after tool item ${itemId} completed`);
        }
        call.arguments += readString(event, "delta");
        break;
      }
      case "error":
      case "response.failed":
      case "response.incomplete":
        throw new ProviderStreamError(type);
      case "response.completed":
        completedResponse = asRecord(event.response);
        terminalEventType = type;
        break;
      default:
        unknownEventCount += 1;
    }
  }

  const incompleteToolCallCount = [...toolCalls.keys()].filter(
    (itemId) => !completedToolItemIds.has(itemId),
  ).length;
  if (!completedResponse || incompleteToolCallCount > 0) {
    throw new IncompleteResponseError(incompleteToolCallCount || toolCalls.size);
  }

  const usage = asRecord(completedResponse.usage);
  return {
    completed: true,
    requestId,
    text,
    reasoningSummary,
    providerOpaqueState: [...providerOpaqueState].map(([itemId, encryptedContent]) => ({
      itemId,
      encryptedContent,
    })),
    structuredOutput: options.structuredOutput ? JSON.parse(text) : undefined,
    toolCalls: [...toolCalls.values()].filter((toolCall) => completedToolItemIds.has(toolCall.itemId)),
    unknownEventCount,
    usage: {
      inputTokens: readNumber(usage, "input_tokens"),
      outputTokens: readNumber(usage, "output_tokens"),
      totalTokens: readNumber(usage, "total_tokens"),
    },
  };
}
