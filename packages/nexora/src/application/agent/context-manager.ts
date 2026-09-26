import type { ModelItem } from "../../domain/model.js";
import type { ValidatedStepSnapshot } from "../../domain/step-snapshot.js";
import {
  createModelRequest,
  type ModelInputItem,
  type ModelRequest,
  type ModelRequestLimits,
} from "../../ports/model-provider.js";

export interface ContextManagerOptions {
  readonly limits: ModelRequestLimits;
}

export interface BuildModelRequestInput {
  readonly snapshot: ValidatedStepSnapshot;
  readonly modelItems: readonly ModelItem[];
}

export class ContextManager {
  readonly #limits: ModelRequestLimits;

  constructor(options: ContextManagerOptions) {
    this.#limits = options.limits;
  }

  buildModelRequest({ snapshot, modelItems }: BuildModelRequestInput): ModelRequest {
    const itemsById = new Map(modelItems.map((item) => [item.id, item]));
    const input = snapshot.context.itemIds.map((itemId) => {
      const item = itemsById.get(itemId);
      if (!item) {
        throw new TypeError(`StepSnapshot references missing ModelItem ${itemId}`);
      }
      return modelItemToInputItem(item, snapshot);
    });
    return createModelRequest({ snapshot, input, limits: this.#limits });
  }
}

function modelItemToInputItem(item: ModelItem, snapshot: ValidatedStepSnapshot): ModelInputItem {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning_summary":
      return { type: item.type, itemId: item.id, text: item.text };
    case "tool_call":
      return {
        type: item.type,
        itemId: item.id,
        callId: item.callId,
        callIndex: item.callIndex,
        name: item.name,
        argumentsJson: item.argumentsJson,
      };
    case "tool_output":
      return {
        type: item.type,
        itemId: item.id,
        callId: item.callId,
        status: item.status,
        output: item.output,
      };
    case "provider_opaque_state":
      if (
        !snapshot.model.capabilities.providerOpaqueState ||
        item.provider !== snapshot.model.provider ||
        item.compatibilityKey !== snapshot.model.opaqueStateCompatibilityKey
      ) {
        throw new TypeError("Provider opaque state is incompatible with the StepSnapshot model");
      }
      return {
        type: item.type,
        itemId: item.id,
        providerItemId: item.providerItemId,
        provider: item.provider,
        compatibilityKey: item.compatibilityKey,
        payloadVersion: item.payloadVersion,
        payload: item.payload,
      };
  }
}
