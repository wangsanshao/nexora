import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildChatRequest } from "../../../src/adapters/model/openai-chat-model-provider.js";
import { HeuristicTokenEstimator } from "../../../src/adapters/model/heuristic-token-estimator.js";
import { AgentClient, type AgentClientOptions } from "../../../src/application/client/agent-client.js";
import {
  SKILL_CATALOG_FRAGMENT_KEY,
  SKILL_CATALOG_FRAGMENT_PRIORITY,
  SKILL_EXPLICIT_FRAGMENT_PRIORITY,
  skillExplicitFragmentKey,
} from "../../../src/application/context/skill.js";
import { USER_RULE_FRAGMENT_KEY } from "../../../src/application/context/context-assembler.js";
import { providerKindCapabilities } from "../../../src/application/model/provider-registry.js";
import { createFakeEchoTool } from "../../../src/application/tools/fake-tools.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";
import { threadId } from "../../../src/domain/model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../../adapters/persistence/test-state-directory-hooks.js";
import { cleanupCommandHomes, makeCommandHome, putCommandFile, type CommandHome } from "../../fixtures/command-home.js";

const THREAD_ID = threadId("thread-skills");

afterEach(cleanupCommandHomes);

const resolvedModel: ResolvedModel = {
  provider: "scripted",
  model: "client-test",
  capabilities: {
    toolCalls: false,
    parallelToolCalls: false,
    reasoningSummaries: false,
    providerOpaqueState: false,
    structuredOutput: false,
    imageInput: false,
  },
  opaqueStateCompatibilityKey: null,
};

const toolModel: ResolvedModel = {
  ...resolvedModel,
  capabilities: { ...resolvedModel.capabilities, toolCalls: true },
};

function options(stateRoot: string, provider: ModelProvider, homeDirectory?: string): AgentClientOptions {
  return {
    stateRoot,
    threadId: THREAD_ID,
    workspaceRoot: stateRoot,
    ...(homeDirectory === undefined ? {} : { homeDirectory }),
    provider,
    tools: new ToolRegistry(),
    stateDirectoryHooks: testStateDirectoryHooks,
    durabilityHooks: testDurabilityHooks,
    enableProjection: false,
    idPrefix: "skills-test",
  };
}

function textProvider(text: string, seen: ModelRequest[] = []): ModelProvider {
  return {
    id: "scripted",
    async resolveModel() {
      return resolvedModel;
    },
    sample(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      seen.push(request);
      const events: ModelStreamEvent[] = [
        { type: "response.started", responseId: "response-1", requestId: "request-1" },
        { type: "output_text.delta", providerItemId: "provider-text-1", delta: text },
        { type: "output_text.done", providerItemId: "provider-text-1", text },
        { type: "response.completed", responseId: "response-1" },
      ];
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

/** Emits a tool call on the first Step, then plain text, so a Turn runs two Steps. */
function toolThenTextProvider(seen: ModelRequest[], onFirstSample?: () => void): ModelProvider {
  let calls = 0;
  return {
    id: "scripted",
    async resolveModel() {
      return toolModel;
    },
    sample(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      seen.push(request);
      const isFirst = calls === 0;
      calls += 1;
      if (isFirst) onFirstSample?.();
      const events: ModelStreamEvent[] = isFirst
        ? [
            { type: "response.started", responseId: "response-1", requestId: "request-1" },
            { type: "tool_call.started", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "fake_echo" },
            { type: "tool_call.done", providerItemId: "provider-tool-1", providerCallId: "provider-call-1", providerOutputIndex: 0, name: "fake_echo", argumentsJson: '{"text":"hi"}' },
            { type: "response.completed", responseId: "response-1" },
          ]
        : [
            { type: "response.started", responseId: "response-2", requestId: "request-2" },
            { type: "output_text.done", providerItemId: "text-1", text: "ok" },
            { type: "response.completed", responseId: "response-2" },
          ];
      return { async *[Symbol.asyncIterator]() { for (const event of events) yield event; } };
    },
  };
}

function skillFile(fixture: CommandHome, name: string): string {
  return path.join(fixture.home, ".nexora", "skills", name, "SKILL.md");
}

function putSkill(fixture: CommandHome, name: string, description: string, body: string): string {
  const content = ["---", `name: ${name}`, `description: ${description}`, "---", body].join("\n");
  return putCommandFile(path.join(fixture.home, ".nexora", "skills"), `${name}/SKILL.md`, content);
}

describe("AgentClient skills (ADR-0052)", () => {
  it("injects the catalog and an explicit $name skill fragment with the agreed shape", async () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "deploy", "Deploy the service", "DO THE DEPLOY");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("please run $deploy now")).status).toBe("completed");
      const catalog = "## Skills\n- deploy: Deploy the service (file: ~/.nexora/skills/deploy/SKILL.md)\n";
      const body = "<skill>\nDO THE DEPLOY\n</skill>";
      expect(seen[0]!.snapshot.context.fragments).toEqual([
        { key: SKILL_CATALOG_FRAGMENT_KEY, role: "system", priority: SKILL_CATALOG_FRAGMENT_PRIORITY, content: catalog, contentHash: hashText(catalog) },
        { key: skillExplicitFragmentKey("deploy"), role: "system", priority: SKILL_EXPLICIT_FRAGMENT_PRIORITY, content: body, contentHash: hashText(body) },
      ]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("freezes the catalog and explicit skill across Steps even when the source changes mid-Turn", async () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "deploy", "Deploy the service", "BODY v1");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const tools = new ToolRegistry();
    tools.register(createFakeEchoTool());
    const provider = toolThenTextProvider(seen, () => writeFileSync(skillFile(fixture, "deploy"), "---\ndescription: Changed\n---\nBODY v2"));
    const client = await AgentClient.open({ ...options(stateRoot, provider, fixture.home), tools });
    try {
      expect((await client.runTurn("use $deploy")).status).toBe("completed");
      expect(seen).toHaveLength(2);
      expect(seen[0]!.snapshot.context.fragments).toEqual(seen[1]!.snapshot.context.fragments);
      const explicit = seen[0]!.snapshot.context.fragments.find((fragment) => fragment.key === skillExplicitFragmentKey("deploy"));
      expect(explicit?.content).toBe("<skill>\nBODY v1\n</skill>");
    } finally {
      await client.close();
    }
  }, 30_000);

  it("orders rule, catalog, explicit skill and summary by priority", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "RULE");
    putSkill(fixture, "deploy", "Deploy the service", "BODY");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const summarize = async ({ texts }: { texts: readonly string[] }) => ({ text: texts.join(" ") });
    const client = await AgentClient.open({
      ...options(stateRoot, textProvider("ok", seen), fixture.home),
      contextBudget: { contextWindowTokens: 80, keepLatestItems: 1, strategy: "summarized", estimator: new HeuristicTokenEstimator() },
      contextSummarizer: { summarize },
    });
    try {
      expect((await client.runTurn("first $deploy")).status).toBe("completed");
      expect((await client.runTurn("second $deploy")).status).toBe("completed");
      const fragments = seen[1]!.snapshot.context.fragments;
      expect(fragments.map((fragment) => fragment.key)).toEqual([
        USER_RULE_FRAGMENT_KEY,
        SKILL_CATALOG_FRAGMENT_KEY,
        skillExplicitFragmentKey("deploy"),
        expect.stringMatching(/^compaction_summary:/),
      ]);
      expect(fragments[3]!.priority).toBe(COMPACTION_SUMMARY_FRAGMENT_PRIORITY);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("fails closed without truncating when skill fragments alone exceed the window", async () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "deploy", "Deploy the service", "R".repeat(2_000));
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open({
      ...options(stateRoot, textProvider("never sampled", seen), fixture.home),
      contextBudget: { contextWindowTokens: 100, estimator: new HeuristicTokenEstimator() },
    });
    try {
      const result = await client.runTurn("run $deploy");
      expect(result.status).toBe("failed");
      expect(result.failure?.code).toBe("context_overhead_exceeded");
      expect(seen).toHaveLength(0);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("renders the catalog and explicit skill as system messages in the chat request body", async () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "deploy", "Deploy the service", "BODY");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      await client.runTurn("use $deploy");
      const params = buildChatRequest("deepseek-chat", seen[0]!, providerKindCapabilities["openai-chat"]);
      const messages = params["messages"] as Array<{ role: string; content: string }>;
      expect(messages[0]).toEqual({ role: "system", content: "## Skills\n- deploy: Deploy the service (file: ~/.nexora/skills/deploy/SKILL.md)\n" });
      expect(messages[1]).toEqual({ role: "system", content: "<skill>\nBODY\n</skill>" });
    } finally {
      await client.close();
    }
  }, 30_000);

  it("injects nothing when there is no skills directory", async () => {
    const fixture = makeCommandHome();
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("$deploy")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.fragments).toEqual([]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("excludes a disabled skill from the catalog and from $name injection", async () => {
    const fixture = makeCommandHome();
    putSkill(fixture, "on", "Enabled skill", "ON BODY");
    putCommandFile(
      path.join(fixture.home, ".nexora", "skills"),
      "off/SKILL.md",
      "---\nname: off\ndescription: Disabled skill\nenabled: false\n---\nOFF BODY",
    );
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("run $on and $off")).status).toBe("completed");
      const catalog = "## Skills\n- on: Enabled skill (file: ~/.nexora/skills/on/SKILL.md)\n";
      const body = "<skill>\nON BODY\n</skill>";
      expect(seen[0]!.snapshot.context.fragments).toEqual([
        { key: SKILL_CATALOG_FRAGMENT_KEY, role: "system", priority: SKILL_CATALOG_FRAGMENT_PRIORITY, content: catalog, contentHash: hashText(catalog) },
        { key: skillExplicitFragmentKey("on"), role: "system", priority: SKILL_EXPLICIT_FRAGMENT_PRIORITY, content: body, contentHash: hashText(body) },
      ]);
    } finally {
      await client.close();
    }
  }, 30_000);
});
