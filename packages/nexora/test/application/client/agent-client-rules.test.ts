import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildChatRequest } from "../../../src/adapters/model/openai-chat-model-provider.js";
import { HeuristicTokenEstimator } from "../../../src/adapters/model/heuristic-token-estimator.js";
import { AgentClient, type AgentClientOptions } from "../../../src/application/client/agent-client.js";
import {
  RULES_DIRECTORY_FRAGMENT_PRIORITY,
  USER_RULE_FRAGMENT_KEY,
  USER_RULE_FRAGMENT_PRIORITY,
  rulesDirectoryFragmentKey,
} from "../../../src/application/context/context-assembler.js";
import { providerKindCapabilities } from "../../../src/application/model/provider-registry.js";
import { createFakeEchoTool } from "../../../src/application/tools/fake-tools.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";
import { threadId } from "../../../src/domain/model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../../src/ports/model-provider.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../../adapters/persistence/test-state-directory-hooks.js";
import { cleanupCommandHomes, makeCommandHome, putCommandFile, type CommandHome } from "../../fixtures/command-home.js";

const THREAD_ID = threadId("thread-rules");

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
    idPrefix: "rules-test",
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

function ruleFile(fixture: CommandHome): string {
  return path.join(fixture.home, ".nexora", "AGENTS.md");
}

function ruleDirFile(fixture: CommandHome, name: string): string {
  return path.join(fixture.home, ".nexora", "rules", name);
}

describe("AgentClient user rules (ADR-0051)", () => {
  it("injects the rule fragment into the ModelRequest snapshot with the agreed shape", async () => {
    const fixture = makeCommandHome();
    const content = "# standing rules\nBe concise.\n";
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", content);
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.fragments).toEqual([{
        key: USER_RULE_FRAGMENT_KEY,
        role: "system",
        priority: USER_RULE_FRAGMENT_PRIORITY,
        content,
        contentHash: hashText(content),
      }]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("freezes the rule across Steps of one Turn even when the file changes mid-Turn", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "rule v1");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const tools = new ToolRegistry();
    tools.register(createFakeEchoTool());
    const provider = toolThenTextProvider(seen, () => writeFileSync(ruleFile(fixture), "rule v2"));
    const client = await AgentClient.open({ ...options(stateRoot, provider, fixture.home), tools });
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      expect(seen).toHaveLength(2);
      // Both Steps read the same frozen content, despite the on-disk change.
      expect(seen[0]!.snapshot.context.fragments).toEqual([{
        key: USER_RULE_FRAGMENT_KEY,
        role: "system",
        priority: USER_RULE_FRAGMENT_PRIORITY,
        content: "rule v1",
        contentHash: hashText("rule v1"),
      }]);
      expect(seen[1]!.snapshot.context.fragments).toEqual(seen[0]!.snapshot.context.fragments);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("keeps the rule ahead of the compaction summary", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "RULE");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const summarize = async ({ texts }: { texts: readonly string[] }) => ({ text: texts.join(" ") });
    const client = await AgentClient.open({
      ...options(stateRoot, textProvider("ok", seen), fixture.home),
      contextBudget: {
        contextWindowTokens: 20,
        keepLatestItems: 1,
        strategy: "summarized",
        estimator: new HeuristicTokenEstimator(),
      },
      contextSummarizer: { summarize },
    });
    try {
      expect((await client.runTurn("first")).status).toBe("completed");
      expect((await client.runTurn("second message")).status).toBe("completed");
      const fragments = seen[1]!.snapshot.context.fragments;
      expect(fragments.map((fragment) => fragment.key)).toEqual([
        USER_RULE_FRAGMENT_KEY,
        expect.stringMatching(/^compaction_summary:/),
      ]);
      expect(fragments[0]!.content).toBe("RULE");
      expect(fragments[0]!.priority).toBeLessThan(COMPACTION_SUMMARY_FRAGMENT_PRIORITY);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("fails closed without truncating when the rule alone exceeds the window", async () => {
    const fixture = makeCommandHome();
    // A rule well within the 32 KiB file limit, but too large for a tiny window.
    const content = "R".repeat(2_000);
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", content);
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open({
      ...options(stateRoot, textProvider("never sampled", seen), fixture.home),
      contextBudget: { contextWindowTokens: 100, estimator: new HeuristicTokenEstimator() },
    });
    try {
      const result = await client.runTurn("hello");
      expect(result.status).toBe("failed");
      expect(result.failure?.code).toBe("context_overhead_exceeded");
      expect(seen).toHaveLength(0);
      expect(client.snapshot()!.checkpoints).toHaveLength(0);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("injects nothing when the rule file is missing or empty", async () => {
    const fixture = makeCommandHome();
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.fragments).toEqual([]);
    } finally {
      await client.close();
    }

    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "");
    const seen2: ModelRequest[] = [];
    const client2 = await AgentClient.open(options(path.join(fixture.root, "state2"), textProvider("ok", seen2), fixture.home));
    try {
      expect((await client2.runTurn("hi")).status).toBe("completed");
      expect(seen2[0]!.snapshot.context.fragments).toEqual([]);
    } finally {
      await client2.close();
    }
  }, 30_000);

  it("renders the rule as a system message in the chat request body", async () => {
    const fixture = makeCommandHome();
    const content = "Be careful.";
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", content);
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      await client.runTurn("hi");
      const params = buildChatRequest("deepseek-chat", seen[0]!, providerKindCapabilities["openai-chat"]);
      const messages = params["messages"] as Array<{ role: string; content: string }>;
      expect(messages[0]).toEqual({ role: "system", content });
    } finally {
      await client.close();
    }
  }, 30_000);

  it("injects rules directory fragments ahead of the AGENTS.md instructions", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/zeta.md", "RULE ZETA");
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/alpha.md", "RULE ALPHA");
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "INSTRUCTIONS");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.fragments).toEqual([
        {
          key: rulesDirectoryFragmentKey("alpha.md"),
          role: "system",
          priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
          content: "RULE ALPHA",
          contentHash: hashText("RULE ALPHA"),
        },
        {
          key: rulesDirectoryFragmentKey("zeta.md"),
          role: "system",
          priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
          content: "RULE ZETA",
          contentHash: hashText("RULE ZETA"),
        },
        {
          key: USER_RULE_FRAGMENT_KEY,
          role: "system",
          priority: USER_RULE_FRAGMENT_PRIORITY,
          content: "INSTRUCTIONS",
          contentHash: hashText("INSTRUCTIONS"),
        },
      ]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("freezes rules directory entries across Steps even when a rule file changes mid-Turn", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/a.md", "rule v1");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const tools = new ToolRegistry();
    tools.register(createFakeEchoTool());
    const provider = toolThenTextProvider(seen, () => writeFileSync(ruleDirFile(fixture, "a.md"), "rule v2"));
    const client = await AgentClient.open({ ...options(stateRoot, provider, fixture.home), tools });
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      expect(seen).toHaveLength(2);
      const expected = [{
        key: rulesDirectoryFragmentKey("a.md"),
        role: "system",
        priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
        content: "rule v1",
        contentHash: hashText("rule v1"),
      }];
      expect(seen[0]!.snapshot.context.fragments).toEqual(expected);
      expect(seen[1]!.snapshot.context.fragments).toEqual(expected);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("keeps rules and AGENTS.md ahead of the compaction summary", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/a.md", "RULE A");
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "INSTRUCTIONS");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const summarize = async ({ texts }: { texts: readonly string[] }) => ({ text: texts.join(" ") });
    const client = await AgentClient.open({
      ...options(stateRoot, textProvider("ok", seen), fixture.home),
      contextBudget: {
        contextWindowTokens: 40,
        keepLatestItems: 1,
        strategy: "summarized",
        estimator: new HeuristicTokenEstimator(),
      },
      contextSummarizer: { summarize },
    });
    try {
      expect((await client.runTurn("first")).status).toBe("completed");
      expect((await client.runTurn("second message")).status).toBe("completed");
      const fragments = seen[1]!.snapshot.context.fragments;
      expect(fragments.map((fragment) => fragment.key)).toEqual([
        rulesDirectoryFragmentKey("a.md"),
        USER_RULE_FRAGMENT_KEY,
        expect.stringMatching(/^compaction_summary:/),
      ]);
      expect(fragments[0]!.content).toBe("RULE A");
      expect(fragments[1]!.content).toBe("INSTRUCTIONS");
      expect(fragments[1]!.priority).toBeLessThan(COMPACTION_SUMMARY_FRAGMENT_PRIORITY);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("injects a frontmatter name and strips the frontmatter from the body", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/code.md", "---\nname: Code Style\n---\nBe concise.\n");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.fragments).toEqual([{
        key: "rule:user:Code Style",
        role: "system",
        priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
        content: "Be concise.",
        contentHash: hashText("Be concise."),
      }]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("skips a rule disabled by frontmatter", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/off.md", "---\nenabled: false\n---\nhidden\n");
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/on.md", "visible");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.fragments).toEqual([{
        key: rulesDirectoryFragmentKey("on.md"),
        role: "system",
        priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
        content: "visible",
        contentHash: hashText("visible"),
      }]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("skips a rule whose file name collides with the AGENTS.md instructions", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/AGENTS.md", "rule named AGENTS.md\n");
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "INSTRUCTIONS");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      // The rules/AGENTS.md rule is skipped (its key collides); only the
      // project-instructions AGENTS.md fragment is injected.
      expect(seen[0]!.snapshot.context.fragments).toEqual([{
        key: USER_RULE_FRAGMENT_KEY,
        role: "system",
        priority: USER_RULE_FRAGMENT_PRIORITY,
        content: "INSTRUCTIONS",
        contentHash: hashText("INSTRUCTIONS"),
      }]);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("deduplicates rules with the same frontmatter name, first file winning", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/a.md", "---\nname: shared\n---\nfirst\n");
    putCommandFile(path.join(fixture.home, ".nexora"), "rules/b.md", "---\nname: shared\n---\nsecond\n");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hi")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.fragments).toEqual([{
        key: "rule:user:shared",
        role: "system",
        priority: RULES_DIRECTORY_FRAGMENT_PRIORITY,
        content: "first",
        contentHash: hashText("first"),
      }]);
    } finally {
      await client.close();
    }
  }, 30_000);
});
