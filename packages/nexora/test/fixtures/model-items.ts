import type { JsonValue } from "../../src/domain/json-value.js";
import {
  modelItemId,
  samplingStepId,
  threadId,
  toolCallId,
  turnId,
  type ModelItem,
} from "../../src/domain/model.js";

const THREAD_ID = threadId("thread-1");
const TURN_ID = turnId("turn-1");
const STEP_ID = samplingStepId("step-1");
let sequence = 0;

function nextSequence(): number {
  sequence += 1;
  return sequence;
}

export function userMessageFixture(text: string): ModelItem {
  const sequenceValue = nextSequence();
  return {
    type: "user_message",
    id: modelItemId(`user-${sequenceValue}`),
    threadId: THREAD_ID,
    turnId: TURN_ID,
    appendedRecordSequence: sequenceValue,
    text,
  };
}

export function assistantMessageFixture(text: string): ModelItem {
  const sequenceValue = nextSequence();
  return {
    type: "assistant_message",
    id: modelItemId(`assistant-${sequenceValue}`),
    threadId: THREAD_ID,
    turnId: TURN_ID,
    stepId: STEP_ID,
    appendedRecordSequence: sequenceValue,
    text,
  };
}

export function toolCallFixture(call: string, name: string, argumentsJson: string): ModelItem {
  const sequenceValue = nextSequence();
  return {
    type: "tool_call",
    id: modelItemId(`call-item-${sequenceValue}`),
    threadId: THREAD_ID,
    turnId: TURN_ID,
    stepId: STEP_ID,
    appendedRecordSequence: sequenceValue,
    callId: toolCallId(call),
    callIndex: 0,
    name,
    argumentsJson,
    argumentsHash: `hash-${call}`,
    providerItemId: `provider-${call}`,
    providerCallId: `provider-call-${call}`,
    providerOutputIndex: 0,
  };
}

export function toolOutputFixture(call: string, output: JsonValue): ModelItem {
  const sequenceValue = nextSequence();
  return {
    type: "tool_output",
    id: modelItemId(`output-item-${sequenceValue}`),
    threadId: THREAD_ID,
    turnId: TURN_ID,
    stepId: STEP_ID,
    appendedRecordSequence: sequenceValue,
    callId: toolCallId(call),
    callIndex: 0,
    status: "ok",
    output,
    outputHash: `output-hash-${call}`,
  };
}
