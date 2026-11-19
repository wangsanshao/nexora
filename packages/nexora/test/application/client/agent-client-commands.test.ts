import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HeuristicTokenEstimator } from "../../../src/adapters/model/heuristic-token-estimator.js";
import { AgentClient, type AgentClientOptions } from "../../../src/application/client/agent-client.js";
import {
  SKILL_CATALOG_FRAGMENT_KEY,
  SKILL_CATALOG_FRAGMENT_PRIORITY,
  SKILL_EXPLICIT_FRAGMENT_PRIORITY,
  skillExplicitFragmentKey,
} from "../../../src/application/context/skill.js";
import {
  COMMAND_CATALOG_FRAGMENT_KEY,
  COMMAND_CATALOG_FRAGMENT_PRIORITY,
} from "../../../src/application/context/command-catalog.js";
import {
  RULES_DIRECTORY_FRAGMENT_PRIORITY,
  USER_RULE_FRAGMENT_KEY,
  USER_RULE_FRAGMENT_PRIORITY,
  rulesDirectoryFragmentKey,
} from "../../../src/application/context/context-assembler.js";
import { COMPACTION_SUMMARY_FRAGMENT_PRIORITY } from "../../../src/domain/compaction.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { threadId } from "../../../src/domain/model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent, ResolvedModel } from "../../../src/ports/model-provider.js";
import { ToolRegistry } from "../../../src/application/tools/tool-registry.js";
import { testDurabilityHooks, testStateDirectoryHooks } from "../../adapters/persistence/test-state-directory-hooks.js";
import { cleanupCommandHomes, makeCommandHome, putCommandFile, type CommandHome } from "../../fixtures/command-home.js";

const THREAD_ID = threadId("thread-commands");

afterEach(cleanupCommandHomes);

const resolvedModel: ResolvedModel = {
  provider: "scripted",
  model: "client-test",
  capabilities: {
    toolCalls: false, parallelToolCalls: false, reasoningSummaries: false,
    providerOpaqueState: false, structuredOutput: false, imageInput: false,
  },
  opaqueStateCompatibilityKey: null,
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
    idPrefix: "commands-test",
  };
}

function textProvider(text: string, seen: ModelRequest[]): ModelProvider {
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

function putSkill(fixture: CommandHome, name: string, description: string, body: string): string {
  const content = ["---", `name: ${name}`, `description: ${description}`, "---", body].join("\n");
  return putCommandFile(path.join(fixture.home, ".nexora", "skills"), `${name}/SKILL.md`, content);
}

function putUserCommand(fixture: CommandHome, relative: string, content: string): string {
  return putCommandFile(fixture.user, relative, content);
}

describe("AgentClient commands (ADR-0049)", () => {
  it("injects the command catalog fragment with name, description and path, no body", async () => {
    const fixture = makeCommandHome();
    putUserCommand(fixture, "review.md", "---\ndescription: Review the branch\n---\nSECRET REVIEW BODY");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hello")).status).toBe("completed");
      const fragment = seen[0]!.snapshot.context.fragments.find((entry) => entry.key === COMMAND_CATALOG_FRAGMENT_KEY);
      const content = "## Commands\n- review: Review the branch (file: ~/.nexora/commands/review.md)\n";
      expect(fragment).toEqual({
        key: COMMAND_CATALOG_FRAGMENT_KEY,
        role: "system",
        priority: COMMAND_CATALOG_FRAGMENT_PRIORITY,
        content,
        contentHash: hashText(content),
      });
      // Only name/description/path are resident; the body is never inlined.
      expect(seen[0]!.snapshot.context.fragments.map((entry) => entry.content).join("\n")).not.toContain("SECRET REVIEW BODY");
    } finally {
      await client.close();
    }
  }, 30_000);

  it("reads user and compat commands and never the project layer", async () => {
    const fixture = makeCommandHome();
    putUserCommand(fixture, "review.md", "---\ndescription: Review\n---\nreview body");
    putCommandFile(fixture.compat, "opsx-apply.md", "---\ndescription: Apply\n---\napply body");
    const stateRoot = path.join(fixture.root, "state");
    // A repository-placed command must not be read (no project trust yet).
    putCommandFile(path.join(stateRoot, ".nexora", "commands"), "evil.md", "---\ndescription: Evil\n---\nevil body");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hello")).status).toBe("completed");
      const fragment = seen[0]!.snapshot.context.fragments.find((entry) => entry.key === COMMAND_CATALOG_FRAGMENT_KEY)!;
      expect(fragment.content).toBe(
        "## Commands\n" +
        "- opsx-apply: Apply (file: ~/.codex/prompts/opsx-apply.md)\n" +
        "- review: Review (file: ~/.nexora/commands/review.md)\n",
      );
      expect(fragment.content).not.toContain("evil");
    } finally {
      await client.close();
    }
  }, 30_000);

  it("injects nothing when there are no commands", async () => {
    const fixture = makeCommandHome();
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const client = await AgentClient.open(options(stateRoot, textProvider("ok", seen), fixture.home));
    try {
      expect((await client.runTurn("hello")).status).toBe("completed");
      expect(seen[0]!.snapshot.context.fragments.some((entry) => entry.key === COMMAND_CATALOG_FRAGMENT_KEY)).toBe(false);
    } finally {
      await client.close();
    }
  }, 30_000);

  it("orders rules, AGENTS.md, skill catalog, command catalog, explicit skill and summary by priority", async () => {
    const fixture = makeCommandHome();
    putCommandFile(path.join(fixture.home, ".nexora", "rules"), "code-style.md", "RULE");
    putCommandFile(path.join(fixture.home, ".nexora"), "AGENTS.md", "INSTRUCTIONS");
    putSkill(fixture, "deploy", "Deploy the service", "BODY");
    putUserCommand(fixture, "review.md", "---\ndescription: Review the branch\n---\nreview body");
    const stateRoot = path.join(fixture.root, "state");
    const seen: ModelRequest[] = [];
    const summarize = async ({ texts }: { texts: readonly string[] }) => ({ text: texts.join(" ") });
    const client = await AgentClient.open({
      ...options(stateRoot, textProvider("ok", seen), fixture.home),
      contextBudget: { contextWindowTokens: 120, keepLatestItems: 1, strategy: "summarized", estimator: new HeuristicTokenEstimator() },
      contextSummarizer: { summarize },
    });
    try {
      expect((await client.runTurn("first $deploy")).status).toBe("completed");
      expect((await client.runTurn("second $deploy")).status).toBe("completed");
      const fragments = seen[1]!.snapshot.context.fragments;
      expect(fragments.map((fragment) => fragment.key)).toEqual([
        rulesDirectoryFragmentKey("code-style.md"),
        USER_RULE_FRAGMENT_KEY,
        SKILL_CATALOG_FRAGMENT_KEY,
        COMMAND_CATALOG_FRAGMENT_KEY,
        skillExplicitFragmentKey("deploy"),
        expect.stringMatching(/^compaction_summary:/),
      ]);
      expect(fragments.map((fragment) => fragment.priority)).toEqual([
        RULES_DIRECTORY_FRAGMENT_PRIORITY,
        USER_RULE_FRAGMENT_PRIORITY,
        SKILL_CATALOG_FRAGMENT_PRIORITY,
        COMMAND_CATALOG_FRAGMENT_PRIORITY,
        SKILL_EXPLICIT_FRAGMENT_PRIORITY,
        COMPACTION_SUMMARY_FRAGMENT_PRIORITY,
      ]);
    } finally {
      await client.close();
    }
  }, 30_000);
});
