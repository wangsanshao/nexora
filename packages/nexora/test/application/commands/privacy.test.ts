import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { collectBundleLogs } from "../../../src/cli/commands/doctor-bundle.js";
import { createFileCommandRuntime } from "../../../src/adapters/commands/file-command-runtime.js";
import { createFileLogger, defaultLogDirectory } from "../../../src/adapters/logging/ndjson-file-logger.js";
import { AgentClient } from "../../../src/application/client/agent-client.js";
import { projectLogRecord } from "../../../src/application/observability/log-policy.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { createScriptedChatProvider } from "../../../src/cli/scripted-chat-provider.js";
import { threadId } from "../../../src/domain/model.js";
import { isLogLevel } from "../../../src/ports/logger.js";
import { InProcessTransport } from "../../../src/transports/in-process/in-process-transport.js";
import { TuiSession } from "../../../src/tui/session.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../../adapters/persistence/test-state-directory-hooks.js";
import { cleanupCommandHomes, makeCommandHome, putCommandFile } from "../../fixtures/command-home.js";
import { waitForFirstTurn } from "../../fixtures/wait-for-turn.js";

/**
 * A command's name, text and arguments are the user's own words (ADR-0032:
 * they live in the journal and on screen). They must not reach the channels
 * that leave the process or the machine: the operational log, OTLP and the
 * shareable doctor bundle, or the public event stream. Only that a command ran,
 * where it came from and how large the expansion was may be recorded.
 */

afterEach(cleanupCommandHomes);

const bodyCanary = "CANARY-BODY-7f3a91";
const argumentCanary = "CANARY-ARG-c20e55";
const brokenArgumentCanary = "CANARY-BROKEN-ARG-3b8d";
const nameCanary = "zzcanaryname";
const builtin = ["model", "provider", "attach", "detach", "help"];

describe("privacy of command use", () => {
  it("keeps the name, text and arguments out of logs, OTLP, the doctor bundle and public events", async () => {
    const fixture = makeCommandHome();
    // The scripted provider echoes the first 200 characters, so the canaries sit beyond them.
    putCommandFile(fixture.user, `${nameCanary}.md`, `${"filler line. ".repeat(40)}\n${bodyCanary}\nBody takes $1`);
    const stateRoot = path.join(fixture.root, "state");
    mkdirSync(stateRoot, { mode: 0o700 });
    const sink = createFileLogger({
      directory: defaultLogDirectory(fixture.home),
      invocationId: "inv-canary",
      level: "debug",
    });
    const client = await AgentClient.open({
      stateRoot,
      threadId: threadId("thread-canary"),
      workspaceRoot: fixture.root,
      provider: createScriptedChatProvider(),
      tools: new ToolRegistry(),
      stateDirectoryHooks: testStateDirectoryHooks,
      durabilityHooks: testDurabilityHooks,
      enableProjection: false,
      idPrefix: "canary",
      logger: sink.logger,
      resolveModelProvider: async () => createScriptedChatProvider(),
    });
    const events: unknown[] = [];
    const transport = new InProcessTransport(client);
    const consumer = (async () => {
      for await (const item of transport.events()) events.push(item);
    })();
    const runtime = createFileCommandRuntime({ homeDirectory: fixture.home, codexPrompts: true, builtinNames: builtin });
    const session = new TuiSession(client, { projection: false, commands: runtime, logger: sink.logger });
    let sentText = "";
    try {
      expect(session.runCommand(`/${nameCanary} ${argumentCanary}`)).toBe("sent");
      await waitForFirstTurn(session);
      sentText = client.snapshot()?.modelItems.find((item) => item.type === "user_message")?.text ?? "";
      // A refused invocation is logged by its code alone.
      expect(session.runCommand(`/${nameCanary} "${brokenArgumentCanary}`)).toBe("rejected");
      expect(session.view().notice?.text).toBe("Command not run: command_args_unterminated_quote");
    } finally {
      await session.close();
      await transport.close();
      await consumer;
      await client.close();
      sink.close();
    }
    // Canonical storage (the Thread itself) does hold what the user said; it is the only place.
    expect(sentText).toContain(bodyCanary);
    expect(sentText).toContain(argumentCanary);

    const logDirectory = defaultLogDirectory(fixture.home);
    const logText = readdirSync(logDirectory).filter((name) => name.endsWith(".log"))
      .map((name) => readFileSync(path.join(logDirectory, name), "utf8")).join("\n");
    const records = logText.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);

    const canaries = [bodyCanary, argumentCanary, brokenArgumentCanary, nameCanary];
    for (const canary of canaries) expect(logText, `local log contains ${canary}`).not.toContain(canary);

    // What is recorded: that a command ran, its layer, how big the expansion was.
    const invoked = records.filter((record) => record["event"] === "command.invoked");
    expect(invoked).toHaveLength(1);
    const framing = new Set(["time", "level", "event", "invocationId"]);
    const payload = Object.fromEntries(Object.entries(invoked[0]!).filter(([key]) => !framing.has(key)));
    expect(payload).toEqual({ commandInvoked: true, commandSource: "user", expandedBytes: Buffer.byteLength(sentText, "utf8") });
    const rejected = records.filter((record) => record["event"] === "command.rejected");
    expect(rejected.map((record) => record["code"])).toEqual(["command_args_unterminated_quote"]);

    // OTLP and the doctor bundle get the allow-listed projection, which has none of these fields.
    for (const record of records) {
      const level = record["level"];
      if (!isLogLevel(level)) continue;
      for (const audience of ["otel", "doctor-bundle"] as const) {
        const projected = projectLogRecord(record, audience, level);
        const text = JSON.stringify(projected);
        for (const canary of canaries) expect(text).not.toContain(canary);
        expect(text).not.toContain("commandSource");
        expect(text).not.toContain("commandInvoked");
        expect(text).not.toContain("expandedBytes");
      }
    }
    const bundle = JSON.stringify(collectBundleLogs(fixture.home));
    for (const canary of canaries) expect(bundle).not.toContain(canary);
    expect(bundle).not.toContain("commandSource");

    // The public event stream carries ids and hashes, not message text.
    const publicEvents = JSON.stringify(events);
    expect(publicEvents.length).toBeGreaterThan(100);
    for (const canary of canaries) expect(publicEvents).not.toContain(canary);
  }, 60_000);
});
