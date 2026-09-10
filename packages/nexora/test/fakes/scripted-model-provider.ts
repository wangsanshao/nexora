import { isDeepStrictEqual } from "node:util";

import { deepFreeze } from "../../src/domain/json-value.js";
import {
  ModelProviderError,
  createModelRequest,
  parseResolvedModel,
  type ModelInputItem,
  type ModelProvider,
  type ModelProviderFailure,
  type ModelRequest,
  type ModelStreamEvent,
  type ResolvedModel,
} from "../../src/ports/model-provider.js";

export type ScriptedModelAction =
  | { readonly type: "event"; readonly event: ModelStreamEvent }
  | { readonly type: "wait"; readonly until: Promise<void> }
  | {
      readonly type: "fail";
      readonly message: string;
      readonly failure: ModelProviderFailure;
    };

export interface ScriptedModelScenario {
  readonly actions: readonly ScriptedModelAction[];
}

export class ScriptedModelProvider implements ModelProvider {
  readonly id: string;
  readonly #resolvedModel: ResolvedModel;
  readonly #scenarios: ScriptedModelScenario[];
  readonly #requests: ModelRequest[] = [];

  constructor(
    resolvedModel: ResolvedModel,
    scenarios: readonly ScriptedModelScenario[],
  ) {
    this.#resolvedModel = parseResolvedModel(resolvedModel);
    this.id = this.#resolvedModel.provider;
    this.#scenarios = scenarios.map(ownScenario);
  }

  async resolveModel(requested: string): Promise<ResolvedModel> {
    if (requested !== this.#resolvedModel.model) {
      throw new ModelProviderError(`Unknown scripted model: ${requested}`, {
        kind: "protocol",
        code: "unknown_model",
        requestId: null,
      });
    }
    return this.#resolvedModel;
  }

  async *sample(
    request: ModelRequest,
    signal: AbortSignal,
  ): AsyncIterable<ModelStreamEvent> {
    signal.throwIfAborted();
    const ownedRequest = createModelRequest(request);
    const requestModel = ownedRequest.snapshot.model;
    if (
      requestModel.provider !== this.#resolvedModel.provider ||
      requestModel.model !== this.#resolvedModel.model ||
      !isDeepStrictEqual(requestModel.capabilities, this.#resolvedModel.capabilities) ||
      requestModel.opaqueStateCompatibilityKey !==
        this.#resolvedModel.opaqueStateCompatibilityKey
    ) {
      throw new ModelProviderError("ModelRequest does not match the resolved model", {
        kind: "protocol",
        code: "model_mismatch",
        requestId: null,
      });
    }
    const scenario = this.#scenarios.shift();
    if (!scenario) {
      throw new ModelProviderError("No scripted model scenario remains", {
        kind: "protocol",
        code: "script_exhausted",
        requestId: null,
      });
    }
    this.#requests.push(ownedRequest);

    for (const action of scenario.actions) {
      signal.throwIfAborted();
      switch (action.type) {
        case "event":
          yield deepFreeze(structuredClone(action.event) as ModelStreamEvent);
          break;
        case "wait":
          await waitWithAbort(action.until, signal);
          break;
        case "fail":
          throw new ModelProviderError(action.message, action.failure);
      }
    }
    signal.throwIfAborted();
  }

  async estimateTokens(items: readonly ModelInputItem[]): Promise<number> {
    return new TextEncoder().encode(JSON.stringify(items)).byteLength;
  }

  requests(): readonly ModelRequest[] {
    return Object.freeze([...this.#requests]);
  }

  remainingScenarioCount(): number {
    return this.#scenarios.length;
  }
}

function ownScenario(scenario: ScriptedModelScenario): ScriptedModelScenario {
  const actions = scenario.actions.map((action): ScriptedModelAction => {
    switch (action.type) {
      case "event":
        return deepFreeze({
          type: "event",
          event: structuredClone(action.event) as ModelStreamEvent,
        });
      case "wait":
        return Object.freeze({ type: "wait", until: action.until });
      case "fail":
        return deepFreeze({
          type: "fail",
          message: action.message,
          failure: structuredClone(action.failure) as ModelProviderFailure,
        });
    }
  });
  return Object.freeze({ actions: Object.freeze(actions) });
}

function waitWithAbort(wait: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    wait.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
