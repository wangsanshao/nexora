import type { McpToolSource } from "../../adapters/mcp/stdio-mcp-tool-source.js";
import { AppServer } from "../../app-server/server.js";
import { ApprovalQueue } from "../../application/approval/approval-queue.js";
import { AgentClient } from "../../application/client/agent-client.js";
import { threadId, type ThreadId } from "../../domain/model.js";
import { CliInterruptCoordinator } from "../interrupt-coordinator.js";
import { openInvocationMcp } from "../mcp-invocation.js";
import { formatCliError, reportModelNetwork } from "../output.js";
import { createCliThreadCatalog, parseSurfaceArgs, surfaceOptions } from "../surface.js";
import type { CliIo, CliRunOptions } from "../types.js";

export async function runAppServerCommand(args: readonly string[], io: CliIo, options: CliRunOptions): Promise<number> {
  const parsed = parseSurfaceArgs(args, "app-server", options.resolvedConfig?.config.stateDir);
  if ("ok" in parsed) {
    io.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const stdin = io.stdin;
  if (!stdin) {
    io.stderr.write("app_server_requires_stdio: connect stdin to run the app-server\n");
    return 2;
  }
  const thread = parsed.thread ?? threadId(`thread-app-server-${process.pid}-${Date.now()}`);
  let projectionAvailable = options.projection?.enabled !== false;
  let client: AgentClient | null = null;
  let mcp: McpToolSource | null = null;
  const approvals = new ApprovalQueue();
  const startup = new CliInterruptCoordinator(options.signals, io.stderr, options.shutdownTimeoutMs);
  try {
    reportModelNetwork(options, io);
    const opened = await openInvocationMcp(options, io);
    if ("code" in opened) return opened.exitCode;
    mcp = opened.source;
    const sharedOptions = await surfaceOptions(parsed, approvals, options, "cli-app-server", () => {
      projectionAvailable = false;
    }, startup.signal, mcp?.tools ?? []);
    startup.throwIfInterrupted();
    const openThread = (threadId: ThreadId): Promise<AgentClient> => AgentClient.open({ ...sharedOptions, threadId });
    client = await AgentClient.open({ ...sharedOptions, threadId: thread, signal: startup.signal });
    startup.throwIfInterrupted();
    startup.dispose();
    const catalog = createCliThreadCatalog(parsed.stateRoot, io, options);
    const server = new AppServer({
      client,
      openThread,
      approval: approvals,
      listThreads: (limit) => catalog.listAll(limit),
      stdin,
      stdout: io.stdout as unknown as NodeJS.WritableStream,
      stderr: io.stderr,
    });
    return await server.run();
  } catch (error) {
    if (startup.interrupted) return 130;
    io.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally {
    startup.dispose();
    approvals.close();
    await client?.close().catch(() => undefined);
  }
}
