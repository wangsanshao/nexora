import path from "node:path";
import { homedir, tmpdir } from "node:os";

import { ImageFileError, readImageFiles, type ReadImageFile } from "../../adapters/images/node-image-file-reader.js";
import type { McpToolSource } from "../../adapters/mcp/stdio-mcp-tool-source.js";
import { createNodeApplyPatchTool } from "../../adapters/tools/node-apply-patch-tool.js";
import { createNodeListFilesTool } from "../../adapters/tools/node-list-files-tool.js";
import { createNodeExecTool } from "../../adapters/tools/node-exec-tool.js";
import { createNodeReadFileTool } from "../../adapters/tools/node-read-file-tool.js";
import { createNodeSearchTextTool } from "../../adapters/tools/node-search-text-tool.js";
import { copyImageInputs } from "../../application/agent/image-input.js";
import { AgentClient } from "../../application/client/agent-client.js";
import { defaultMaxSamplingSteps } from "../../application/config/resolver.js";
import { createAutoApproveResolver } from "../../application/tools/auto-approve-resolver.js";
import { PolicyEngine } from "../../application/tools/policy-engine.js";
import { createWriteToolGate } from "../../application/tools/side-effect-safety-gate.js";
import { createFakeReadFileTool } from "../../application/tools/fake-tools.js";
import { ExecaProcessExecBackend } from "../../adapters/process/execa-process-exec-backend.js";
import { ToolRegistry } from "../../application/tools/tool-registry.js";
import { assertNoCredentialFields } from "../../domain/credential-fields.js";
import { cloneJsonValue, type JsonValue } from "../../domain/json-value.js";
import { commandId, correlationId, threadId, turnId, type ModelItem } from "../../domain/model.js";
import { ModelProviderError } from "../../ports/model-provider.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../ports/model-provider.js";
import { createJsonlV1Result, encodeJsonlV1Event, projectTransportEventToJsonlV1 } from "../../protocol/jsonl/v1/index.js";
import { InProcessTransport } from "../../transports/in-process/in-process-transport.js";
import { createCliApprovalResolver } from "../approval-policy.js";
import { CliInterruptCoordinator, CliInterruptedError } from "../interrupt-coordinator.js";
import { cliContextBudget, requestLimits, tokenEstimator } from "../limits.js";
import { hasConfiguredMcp, openInvocationMcp } from "../mcp-invocation.js";
import { formatCliError, reportModelNetwork } from "../output.js";
import { createProviderRuntime } from "../provider-runtime.js";
import type { CliIo, CliRunOptions } from "../types.js";

/** `args` are the arguments after the command name, like every other command. */
export async function runExecCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  const jsonlRequested = args.includes("--jsonl");
  const commandArgs = jsonlRequested ? args.filter((arg) => arg !== "--jsonl") : args;
  if (commandArgs.includes("--fake")) {
    if (options.mcpConfigPath) { io.stderr.write("Fake exec does not accept MCP servers\n"); return 2; }
    const promptParts: string[] = [];
    for (let index = 0; index < commandArgs.length; index += 1) {
      const arg = commandArgs[index]!;
      if (arg === "--workspace" || arg === "--state-dir") { index += 1; continue; }
      if (arg === "--image") { io.stderr.write("Fake exec does not accept images\n"); return 2; }
      if (arg === "--allow-apply-patch") { io.stderr.write("Fake exec does not accept apply_patch\n"); return 2; }
      if (arg === "--allow-node-exec") { io.stderr.write("Fake exec does not accept node_exec\n"); return 2; }
      if (arg !== "--fake") promptParts.push(arg);
    }
    const prompt = promptParts.join(" ");
    if (!prompt || promptParts.some((part) => part.startsWith("--"))) { io.stderr.write("Fake exec requires a prompt and supported options\n"); return 2; }
    if (Buffer.byteLength(prompt) > requestLimits.maxTextBytes) {
      io.stderr.write("Fake prompt exceeds the configured byte limit\n");
      return 2;
    }
    return runExecPreview(prompt, null, io, options, jsonlRequested);
  }
  const parsed = parseReadonlyExecArgs(commandArgs);
  if (!parsed.ok) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  return runExecPreview(parsed.prompt, parsed, io, options, jsonlRequested);
}

interface ScriptedToolCall {
  readonly name: "apply_patch";
  readonly arguments: JsonValue;
}

interface ReadonlyExecArgs {
  readonly ok: true;
  readonly prompt: string;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly stateRoot: string | null;
  readonly allowApplyPatch: boolean;
  readonly allowNodeExec: boolean;
  readonly scriptedToolCall: ScriptedToolCall | null;
  readonly imagePaths: readonly string[];
}

function parseReadonlyExecArgs(args: readonly string[]): ReadonlyExecArgs | { readonly ok: false; readonly error: string } {
  let workspaceRoot = process.cwd();
  let cwd = ".";
  let stateRoot: string | null = null;
  let allowApplyPatch = false;
  let allowNodeExec = false;
  let scriptedToolCall: ScriptedToolCall | null = null;
  const promptParts: string[] = [];
  const imagePaths: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--workspace" || arg === "--cwd" || arg === "--state-dir") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: `${arg} requires a valid path` };
      if (arg === "--workspace") workspaceRoot = value;
      else if (arg === "--cwd") cwd = value;
      else stateRoot = value;
    } else if (arg === "--image") {
      const value = args[++index];
      if (!value || value.includes("\0")) return { ok: false, error: "--image requires a valid path" };
      imagePaths.push(value);
    } else if (arg === "--allow-apply-patch") {
      allowApplyPatch = true;
    } else if (arg === "--allow-node-exec") {
      allowNodeExec = true;
    } else if (arg === "--scripted-tool-call") {
      const value = args[++index];
      if (!value) return { ok: false, error: "--scripted-tool-call requires JSON" };
      const parsed = parseScriptedToolCall(value);
      if (!parsed.ok) return parsed;
      scriptedToolCall = parsed.call;
    } else if (arg.startsWith("--")) {
      return { ok: false, error: "Unknown exec option" };
    } else {
      promptParts.push(arg);
    }
  }
  const prompt = promptParts.join(" ");
  if (Buffer.byteLength(prompt) > requestLimits.maxToolArgumentsBytes || prompt.includes("\0")) {
    return { ok: false, error: "Workspace path exceeds the configured input limit" };
  }
  if (scriptedToolCall && !allowApplyPatch) return { ok: false, error: "--scripted-tool-call requires --allow-apply-patch" };
  if (scriptedToolCall && imagePaths.length > 0) return { ok: false, error: "--image cannot be combined with --scripted-tool-call" };
  if (!prompt && !scriptedToolCall && imagePaths.length === 0) {
    return { ok: false, error: "nexora exec requires a path, --fake <prompt>, --image <path>, or --scripted-tool-call JSON" };
  }
  // An image-only Turn has no prompt; a scripted tool call keeps its placeholder.
  const effectivePrompt = prompt || (scriptedToolCall ? "apply_patch scripted call" : "");
  return { ok: true, prompt: effectivePrompt, workspaceRoot: path.resolve(workspaceRoot), cwd, stateRoot, allowApplyPatch, allowNodeExec, scriptedToolCall, imagePaths };
}

function parseScriptedToolCall(value: string): { readonly ok: true; readonly call: ScriptedToolCall } | { readonly ok: false; readonly error: string } {
  if (Buffer.byteLength(value) > requestLimits.maxToolArgumentsBytes + 256) {
    return { ok: false, error: "--scripted-tool-call exceeds the configured byte limit" };
  }
  try {
    const parsed = cloneJsonValue(JSON.parse(value), requestLimits.inputJson);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "--scripted-tool-call must be a JSON object" };
    }
    if (Object.keys(parsed).some((key) => key !== "name" && key !== "arguments") || !("arguments" in parsed)) {
      return { ok: false, error: "--scripted-tool-call requires only name and arguments" };
    }
    if (parsed.name !== "apply_patch") return { ok: false, error: "--scripted-tool-call only supports apply_patch" };
    assertNoCredentialFields(parsed.arguments, "tool arguments");
    return { ok: true, call: { name: "apply_patch", arguments: parsed.arguments } };
  } catch {
    return { ok: false, error: "Invalid --scripted-tool-call JSON or unsafe credential fields" };
  }
}

async function runExecPreview(prompt: string, options: ReadonlyExecArgs | null, io: CliIo, runOptions: CliRunOptions, jsonl = false): Promise<number> {
  let client: AgentClient | null = null;
  let transport: InProcessTransport | null = null;
  let jsonlStream: Promise<JsonlStreamOutcome> | null = null;
  let cleanupError: unknown;
  let exitCode = 1;
  let summary: { status: string; threadId: string; turnId: string } | null = null;
  let finalText: string | null = null;
  const openai = runOptions.resolvedConfig?.config.provider === "openai";
  // Image bytes are owned before any asynchronous preparation so a later Turn
  // cannot observe a different file than the one the user named.
  let images: readonly ReadImageFile[] = [];
  if (options && options.imagePaths.length > 0) {
    if (!openai) {
      io.stderr.write("--image requires an image-capable provider (--provider openai)\n");
      return 2;
    }
    try {
      // Structure is validated before storage exists, so an unsupported or
      // animated image never creates a Thread or reaches the network.
      const read = readImageFiles(options.imagePaths, { cwd: path.resolve(options.workspaceRoot, options.cwd) });
      copyImageInputs(read);
      // The turn option owns bytes only; metadata is derived again inside the
      // client from the same bytes.
      images = read.map((file) => Object.freeze({ content: file.content }));
    } catch (error) {
      if (error instanceof ImageFileError) {
        io.stderr.write(`${error.code}\n`);
        return 2;
      }
      if (error instanceof ModelProviderError) {
        const code = "code" in error.failure ? error.failure.code : null;
        if (typeof code === "string" && /^image_[a-z_]{1,64}$|^invalid_image_input$|^unsupported_image_format$/.test(code)) {
          io.stderr.write(`${code}\n`);
          return 2;
        }
      }
      throw error;
    }
  }
  let mcpSource: McpToolSource | null = null;
  if (hasConfiguredMcp(runOptions) && options !== null) {
    if (!openai) {
      io.stderr.write("MCP servers require --provider openai\n");
      return 2;
    }
    const opened = await openInvocationMcp(runOptions, io);
    if ("code" in opened) return opened.exitCode;
    mcpSource = opened.source;
  }
  const lifecycle = new CliInterruptCoordinator(runOptions.signals, io.stderr, runOptions.shutdownTimeoutMs);
  try {
    lifecycle.throwIfInterrupted();
    const runId = process.env.NEXORA_FAKE_THREAD_ID ?? `${process.pid}-${Date.now()}`;
    const kind = openai ? "openai" : options ? "readonly" : "fake";
    const thread = threadId(`thread-${kind}-exec-${runId}`);
    const turn = turnId(`turn-${kind}-exec-${runId}`);
    const correlation = correlationId(`correlation-${kind}-exec-${runId}`);
    const workspaceRoot = options?.workspaceRoot ?? "/fake";
    const registry = new ToolRegistry();
    if (openai) {
      reportModelNetwork(runOptions, io);
    } else if (options) {
      registry.register(createNodeReadFileTool({ workspaceRoot, cwd: options.cwd }));
      registry.register(createNodeListFilesTool({ workspaceRoot, cwd: options.cwd }));
      registry.register(createNodeSearchTextTool({ workspaceRoot, cwd: options.cwd }));
      if (options.allowApplyPatch) registry.register(createNodeApplyPatchTool({ workspaceRoot, cwd: options.cwd }));
      if (options.allowNodeExec) registry.register(createNodeExecTool({ workspaceRoot, cwd: options.cwd, backend: new ExecaProcessExecBackend() }));
      io.stderr.write("Execution backend: file (scripted preview)\nOS isolation: unavailable\nPolicy and approval are active, but this is not an OS sandbox.\n");
    } else {
      registry.register(createFakeReadFileTool({ files: { "prompt.txt": prompt } }));
    }
    const effective = runOptions.resolvedConfig;
    const bypass = runOptions.dangerouslyBypassApprovals === true;
    const stateRoot = effective?.config.stateDir ?? options?.stateRoot ?? process.env.NEXORA_STATE_DIR ?? path.join(tmpdir(), options ? "nexora-readonly-state" : "nexora-stage2-state");
    const runtime = openai ? await createProviderRuntime({
      config: effective!, allowModelNetwork: runOptions.allowModelNetwork === true,
      workspaceRoot, cwd: options?.cwd ?? ".", signal: lifecycle.signal,
      homeDirectory: runOptions.configuration?.homeDirectory ?? homedir(),
      scriptedProvider: () => createFakeExecProvider(),
      allowWriteTools: options?.allowApplyPatch === true && runOptions.durabilityAcceptance === true,
      dangerouslyBypassApprovals: bypass,
      allowNodeExec: options?.allowNodeExec === true,
      allowWebSearch: runOptions.allowWebSearch === true,
      ...(mcpSource === null ? {} : { extraTools: mcpSource.tools }),
      ...(runOptions.configuration?.environment ? { environment: runOptions.configuration.environment } : {}),
      ...(runOptions.providerRuntime ? { overrides: runOptions.providerRuntime } : {}),
    }) : null;
    lifecycle.throwIfInterrupted();
    client = await AgentClient.open({
      signal: lifecycle.signal,
      ...(runOptions.logger ? { logger: runOptions.logger } : {}),
      ...(runOptions.telemetry ? { telemetry: runOptions.telemetry } : {}),
      stateRoot,
      threadId: thread,
      workspaceRoot,
      // User-layer rules are read from `<home>/.nexora/AGENTS.md` (ADR-0051).
      homeDirectory: runOptions.configuration?.homeDirectory ?? homedir(),
      ...(options ? { cwd: options.cwd } : {}),
      provider: createFakeExecProvider(options ? prompt : "prompt.txt", options?.scriptedToolCall ?? null),
      tools: registry,
      modelName: "fake-exec-model",
      modelParameters: { ...effective?.config.modelParameters },
      configRevision: effective?.revision ?? "config-1",
      policyRevision: effective?.revision ?? "policy-1",
      ...(effective ? { retryPolicy: effective.config.retryPolicy } : {}),
      contextBudget: effective ? { estimator: tokenEstimator, ...effective.config.contextBudget } : cliContextBudget,
      requestLimits,
      maxSamplingSteps: effective?.config.maxSamplingSteps ?? defaultMaxSamplingSteps,
      mailboxCapacity: 64,
      idPrefix: `cli-${kind}`,
      enableProjection: runOptions.projection?.enabled !== false,
      onProjectionUnavailable: () => io.stderr.write("Projection: unavailable (sqlite_projection_unavailable)\n"),
      toolPolicy: new PolicyEngine({ policyRevision: effective?.revision ?? "policy-1", permissionProfile: bypass ? "dangerous-host-access" : effective?.config.permissionProfile ?? (options?.allowNodeExec ? "dangerous-host-access" : options?.allowApplyPatch ? "workspace-write" : "untrusted"), approvalMode: bypass ? "on-risk" : effective?.config.approvalMode ?? "on-risk" }),
      ...(openai && runtime ? {
        ...runtime,
        approvalResolver: bypass ? createAutoApproveResolver() : createCliApprovalResolver({
          allowApplyPatch: options?.allowApplyPatch === true,
          allowNodeExec: options?.allowNodeExec === true,
          allowMetadataLoss: runOptions.metadataLossAcceptance === true,
        }),
      } : options ? {
        approvalResolver: bypass ? createAutoApproveResolver() : createCliApprovalResolver({
          allowApplyPatch: options.allowApplyPatch,
          allowNodeExec: options.allowNodeExec,
          allowMetadataLoss: runOptions.metadataLossAcceptance === true,
        }),
        sideEffectSafetyGate: createWriteToolGate({
          accepted: runOptions.durabilityAcceptance === true,
          allowedWriteTools: ["apply_patch"],
        }),
      } : {}),
    });
    transport = new InProcessTransport(client);
    if (jsonl) {
      jsonlStream = pumpJsonlStream(transport, io);
    }
    lifecycle.attach(client.interruptTarget(), { commandId: commandId("cli-user-interrupt"), turnId: turn, reason: "user", correlationId: correlation });
    lifecycle.markRunning();
    const result = await transport.runTurn(prompt, {
      turnId: turn,
      correlationId: correlation,
      ...(images.length > 0 ? { images } : {}),
    });
    const state = client.snapshot();
    const failure = findToolOutputFailure(state?.modelItems ?? []);
    if (failure) io.stderr.write(`${failure}\n`);
    if (openai) {
      finalText = (state?.modelItems ?? []).filter((item) => item.type === "assistant_message" && item.turnId === turn)
        .map((item) => item.type === "assistant_message" ? item.text : "").join("\n");
      if (result.failure) io.stderr.write("model_turn_failed\n");
    }
    summary = { status: result.status, threadId: thread, turnId: turn };
    exitCode = result.status === "interrupted" && lifecycle.interrupted ? 130 : result.status === "completed" && !failure ? 0 : 1;
  } catch (error) {
    if (error instanceof CliInterruptedError || lifecycle.interrupted) exitCode = 130;
    else io.stderr.write(`${formatCliError(error)}\n`);
  } finally {
    await mcpSource?.close().catch(() => undefined);
    try { await lifecycle.stop(); }
    catch (error) { cleanupError = error; }
    try {
      if (transport) await transport.close();
      else await client?.close();
    } catch (error) { cleanupError ??= error; }
    lifecycle.dispose();
  }
  let streamed: JsonlStreamOutcome | null = null;
  if (jsonlStream) {
    try { streamed = await jsonlStream; }
    catch (error) {
      io.stderr.write(`${formatCliError(error)}\n`);
      exitCode = 1;
    }
  }
  if (streamed?.faulted) {
    io.stderr.write("JSONL stream faulted (backpressure_overflow); resync from storage before continuing\n");
    exitCode = 1;
  }
  if (cleanupError) {
    io.stderr.write(`${formatCliError(cleanupError)}\n`);
    exitCode = 1;
  }
  if (summary && jsonl && !streamed?.faulted) {
    const result = createJsonlV1Result({
      seq: (streamed?.sequence ?? 0) + 1,
      status: jsonlResultStatus(summary.status),
      threadId: summary.threadId,
      turnId: summary.turnId,
    });
    io.stdout.write(`${encodeJsonlV1Event(result)}\n`);
  } else if (summary && !jsonl) {
    if (openai) {
      if (finalText) io.stdout.write(`${finalText}\n`);
    } else io.stdout.write(`${JSON.stringify({ protocol: "nexora.public.draft", version: 0, type: "turn", ...summary })}\n`);
  }
  return exitCode;
}

interface JsonlStreamOutcome {
  readonly sequence: number;
  readonly faulted: boolean;
}

async function pumpJsonlStream(transport: InProcessTransport, io: CliIo): Promise<JsonlStreamOutcome> {
  let sequence = 0;
  let faulted = false;
  for await (const item of transport.events()) {
    const encoded = projectTransportEventToJsonlV1(item, sequence + 1);
    if (!encoded) continue;
    sequence += 1;
    if (encoded.type === "fault") faulted = true;
    io.stdout.write(`${encodeJsonlV1Event(encoded)}\n`);
  }
  return { sequence, faulted };
}

function jsonlResultStatus(status: string): "completed" | "interrupted" | "failed" | "unknown" {
  return status === "completed" || status === "interrupted" || status === "failed" ? status : "unknown";
}


function findToolOutputFailure(items: readonly ModelItem[]): string | null {
  for (const item of items) {
    if (item.type !== "tool_output" || item.status === "ok") continue;
    const output = item.output;
    if (typeof output === "object" && output !== null && "error" in output) {
      const error = output.error;
      if (typeof error === "object" && error !== null && !Array.isArray(error)) {
        const code = "reasonCode" in error ? error.reasonCode : "code" in error ? error.code : undefined;
        if (typeof code === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(code)) return code;
      }
    }
    return `tool_${item.status}`;
  }
  return null;
}

function createFakeExecProvider(toolPath = "prompt.txt", scriptedToolCall: ScriptedToolCall | null = null): ModelProvider {
  let callCount = 0;
  return {
    id: "scripted",
    async resolveModel(): Promise<ResolvedModel> {
      return {
        provider: "scripted", model: "fake-exec-model",
        capabilities: { toolCalls: true, parallelToolCalls: true, reasoningSummaries: true, providerOpaqueState: false, structuredOutput: false, imageInput: false },
        opaqueStateCompatibilityKey: null,
      };
    },
    sample(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      callCount += 1;
      const events = callCount === 1 ? firstFakeExecResponse(toolPath, scriptedToolCall) : finalFakeExecResponse(request);
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

function firstFakeExecResponse(toolPath: string, scriptedToolCall: ScriptedToolCall | null): readonly ModelStreamEvent[] {
  const name = scriptedToolCall?.name ?? "read_file";
  const argumentsJson = JSON.stringify(scriptedToolCall?.arguments ?? { path: toolPath });
  return [
    { type: "response.started", responseId: "response-1", requestId: "request-1" },
    { type: "tool_call.started", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name },
    { type: "tool_call.done", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name, argumentsJson },
    { type: "response.completed", responseId: "response-1" },
  ];
}

function finalFakeExecResponse(request: ModelRequest): readonly ModelStreamEvent[] {
  const output = request.input.find((item) => item.type === "tool_output")?.output;
  const content = typeof output === "object" && output !== null && "content" in output && typeof output.content === "string" ? output.content : "";
  return [
    { type: "response.started", responseId: "response-2", requestId: "request-2" },
    { type: "output_text.done", providerItemId: "text-1", text: `fake final: ${content}` },
    { type: "response.completed", responseId: "response-2" },
  ];
}
