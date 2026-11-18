import { ModelProviderError } from "../ports/model-provider.js";
import type { CliIo, CliRunOptions } from "./types.js";

export function formatCliError(error: unknown): string {
  if (error instanceof ModelProviderError) {
    const code = "code" in error.failure ? error.failure.code : error.failure.kind;
    return typeof code === "string" && /^(?:credential_(?:missing|unavailable|interaction_required|denied|timeout|invalid|candidate_failure)|model_network_not_allowed|openai_model_required|provider_runtime_unavailable|aborted)$/.test(code)
      ? code : "model_request_failed";
  }
  const messages: string[] = [];
  const seen = new Set<Error>();
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error && !seen.has(current); depth += 1) {
    seen.add(current);
    const message = current.message.replaceAll(/[\x00-\x1f\x7f]/g, " ").slice(0, 256);
    // Only boundary-owned messages are diagnostic content; arbitrary tool/SDK errors are not copied.
    if (/^(State |Thread |JSONL |Journal |Artifact |Export |CLI |shutdown_|production_|tool_|Workspace |Windows |POSIX )/.test(message)) messages.push(message);
    current = current.cause;
  }
  return messages.length ? messages.join(": ") : "CLI execution failed; no sensitive error content was emitted";
}

export function reportModelNetwork(options: CliRunOptions, io: CliIo): void {
  if (options.resolvedConfig?.config.provider !== "openai") return;
  const target = options.resolvedConfig.config.model?.provider ?? "openai";
  const name = target === "openai" ? "OpenAI" : target;
  io.stderr.write(`Model network: explicitly enabled; prompts, history and read workspace content may be sent to ${name} and incur charges.\nExecution backend: file (read-only)\nOS isolation: unavailable; policy and approval are not an OS sandbox.\n`);
}
