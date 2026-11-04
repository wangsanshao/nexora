import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../ports/model-provider.js";

const resolvedModel: ResolvedModel = {
  provider: "scripted",
  model: "scripted-chat",
  // The scripted surface is paired with a real tool catalog, and a StepSnapshot
  // may only expose tools when tool calls are declared. This provider never
  // emits a call; the flags describe what the snapshot is allowed to carry.
  capabilities: {
    toolCalls: true,
    parallelToolCalls: true,
    reasoningSummaries: true,
    providerOpaqueState: false,
    structuredOutput: false,
    imageInput: false,
  },
  opaqueStateCompatibilityKey: null,
};

const maxEchoChars = 200;

/**
 * Deterministic, side-effect-free provider for the TUI skeleton: it echoes the
 * user's last message. It performs no tool calls and no network access, so the
 * interactive surface can be exercised before a live provider is wired in.
 */
export function createScriptedChatProvider(): ModelProvider {
  return {
    id: "scripted",
    async resolveModel(): Promise<ResolvedModel> {
      return resolvedModel;
    },
    sample(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const lastUser = [...request.input].reverse().find((item) => item.type === "user_message");
      const source = lastUser?.type === "user_message" ? lastUser.text : "";
      const reply = `Echo: ${source.length > maxEchoChars ? `${source.slice(0, maxEchoChars)}…` : source}`;
      const events: ModelStreamEvent[] = [
        { type: "response.started", responseId: "response-tui-1", requestId: "request-tui-1" },
        { type: "output_text.delta", providerItemId: "text-tui-1", delta: reply.slice(0, 8) },
        ...(reply.length > 8
          ? [{ type: "output_text.delta", providerItemId: "text-tui-1", delta: reply.slice(8) } satisfies ModelStreamEvent]
          : []),
        { type: "output_text.done", providerItemId: "text-tui-1", text: reply },
        { type: "response.completed", responseId: "response-tui-1" },
      ];
      return {
        async *[Symbol.asyncIterator]() {
          for (const event of events) yield event;
        },
      };
    },
  };
}
