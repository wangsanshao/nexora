import { hashCanonicalJson } from "../../domain/canonical-hash.js";
import { assertNoCredentialFields } from "../../domain/credential-fields.js";
import type { JsonValue } from "../../domain/json-value.js";
import {
  agentItemId,
  modelItemId,
  toolCallId,
  type AgentItemId,
  type ModelItemId,
  type SamplingStepId,
  type ThreadId,
  type ToolCallId,
  type TurnId,
} from "../../domain/model.js";
import type { IdSource } from "../../ports/id-source.js";
import type { ThreadCommand } from "../actor/thread-command.js";
import type { CompletedModelResponse } from "./model-response-collector.js";

export interface ModelResponseNormalizerIds {
  readonly modelItemIds: IdSource;
  readonly agentItemIds: IdSource;
  readonly toolCallIds: IdSource;
}

export interface NormalizeCompletedModelResponseInput {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly stepId: SamplingStepId;
  readonly response: CompletedModelResponse;
  readonly ids: ModelResponseNormalizerIds;
}

export interface NormalizedToolCall {
  readonly callId: ToolCallId;
  readonly itemId: ModelItemId;
  readonly stepId: SamplingStepId;
  readonly callIndex: number;
  readonly name: string;
  readonly argumentsJson: string;
  readonly argumentsHash: string;
  readonly providerItemId: string;
  readonly providerCallId: string;
  readonly providerOutputIndex: number;
}

export interface NormalizedModelResponse {
  readonly modelItemCommands: readonly ThreadCommand[];
  readonly agentItemCommands: readonly ThreadCommand[];
  readonly toolCalls: readonly NormalizedToolCall[];
  readonly finalText: string;
}

export function normalizeCompletedModelResponse({
  threadId,
  turnId,
  stepId,
  response,
  ids,
}: NormalizeCompletedModelResponseInput): NormalizedModelResponse {
  const modelItemCommands: ThreadCommand[] = [];
  const agentItemCommands: ThreadCommand[] = [];
  const toolCalls: NormalizedToolCall[] = [];

  for (const textItem of response.textItems) {
    const modelId = nextModelItemId(ids.modelItemIds);
    const agentId = nextAgentItemId(ids.agentItemIds);
    modelItemCommands.push({
      type: "modelItem.append",
      item: {
        itemType: "assistant_message",
        itemId: modelId,
        threadId,
        turnId,
        stepId,
        text: textItem.text,
      },
    });
    agentItemCommands.push({
      type: "agentItem.append",
      item: {
        itemType: "agentMessage",
        itemId: agentId,
        threadId,
        turnId,
        sourceModelItemId: modelId,
        text: textItem.text,
      },
    });
  }

  for (const reasoningItem of response.reasoningSummaryItems) {
    const modelId = nextModelItemId(ids.modelItemIds);
    const agentId = nextAgentItemId(ids.agentItemIds);
    modelItemCommands.push({
      type: "modelItem.append",
      item: {
        itemType: "reasoning_summary",
        itemId: modelId,
        threadId,
        turnId,
        stepId,
        text: reasoningItem.text,
      },
    });
    agentItemCommands.push({
      type: "agentItem.append",
      item: {
        itemType: "reasoningSummary",
        itemId: agentId,
        threadId,
        turnId,
        sourceModelItemId: modelId,
        text: reasoningItem.text,
      },
    });
  }

  const sortedToolCalls = [...response.toolCalls].sort(
    (left, right) => left.providerOutputIndex - right.providerOutputIndex,
  );
  for (const [callIndex, call] of sortedToolCalls.entries()) {
    const itemId = nextModelItemId(ids.modelItemIds);
    const canonicalCallId = nextToolCallId(ids.toolCallIds);
    const parsedArguments = JSON.parse(call.argumentsJson) as JsonValue;
    assertNoCredentialFields(parsedArguments, "tool arguments");
    const argumentsHash = hashCanonicalJson(parsedArguments);
    const normalized: NormalizedToolCall = {
      callId: canonicalCallId,
      itemId,
      stepId,
      callIndex,
      name: call.name,
      argumentsJson: call.argumentsJson,
      argumentsHash,
      providerItemId: call.providerItemId,
      providerCallId: call.providerCallId,
      providerOutputIndex: call.providerOutputIndex,
    };
    toolCalls.push(normalized);
    modelItemCommands.push({
      type: "modelItem.append",
      item: {
        itemType: "tool_call",
        itemId,
        threadId,
        turnId,
        stepId,
        callId: canonicalCallId,
        callIndex,
        name: call.name,
        argumentsJson: call.argumentsJson,
        argumentsHash,
        providerItemId: call.providerItemId,
        providerCallId: call.providerCallId,
        providerOutputIndex: call.providerOutputIndex,
      },
    });
  }

  for (const opaque of response.opaqueStateItems) {
    modelItemCommands.push({
      type: "modelItem.append",
      item: {
        itemType: "provider_opaque_state",
        itemId: nextModelItemId(ids.modelItemIds),
        threadId,
        turnId,
        stepId,
        providerItemId: opaque.providerItemId,
        provider: opaque.provider,
        compatibilityKey: opaque.compatibilityKey,
        payloadVersion: opaque.payloadVersion,
        payload: opaque.payload,
      },
    });
  }

  return Object.freeze({
    modelItemCommands: Object.freeze(modelItemCommands),
    agentItemCommands: Object.freeze(agentItemCommands),
    toolCalls: Object.freeze(toolCalls),
    finalText: response.textItems.map(({ text }) => text).join(""),
  });
}

function nextModelItemId(source: IdSource): ModelItemId {
  return modelItemId(source.next());
}

function nextAgentItemId(source: IdSource): AgentItemId {
  return agentItemId(source.next());
}

function nextToolCallId(source: IdSource): ToolCallId {
  return toolCallId(source.next());
}
