import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { buildMessagesRequest } from "../../../src/adapters/model/anthropic-messages-model-provider.js";
import { fragmentWireRole } from "../../../src/adapters/model/fragment-roles.js";
import {
  OpenAiChatModelProvider,
  OpenAiChatSdkClient,
  buildChatRequest,
} from "../../../src/adapters/model/openai-chat-model-provider.js";
import { buildOpenAiResponsesBody } from "../../../src/adapters/model/openai-responses-request.js";
import { providerKindCapabilities } from "../../../src/application/model/provider-registry.js";
import { hashText } from "../../../src/domain/canonical-hash.js";
import { parseStepSnapshot, type CapturedContextFragment } from "../../../src/domain/step-snapshot.js";
import { createModelRequest, ModelProviderError, type ModelRequest } from "../../../src/ports/model-provider.js";
import { TEST_STEP_SNAPSHOT_LIMITS } from "../../fixtures/step-snapshot-fixture.js";
import { requestFixture } from "../../application/agent/model-response-collector-fixture.js";

type Role = CapturedContextFragment["role"];

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function fragment(key: string, role: Role, priority: number): CapturedContextFragment {
  const content = `${key} text`;
  return { key, role, priority, content, contentHash: hashText(content) };
}

function withFragments(fragments: readonly CapturedContextFragment[]): ModelRequest {
  const base = requestFixture();
  const snapshot = parseStepSnapshot(
    { ...base.snapshot, context: { ...base.snapshot.context, fragments } },
    TEST_STEP_SNAPSHOT_LIMITS,
  );
  return createModelRequest({
    snapshot,
    input: base.input,
    limits: base.limits,
  });
}

const chat = providerKindCapabilities["openai-chat"];
const messages = providerKindCapabilities["anthropic-messages"];

describe("fragment role contract (ADR-0050)", () => {
  it("maps roles explicitly: system and developer become system, user stays user", () => {
    expect(fragmentWireRole({ key: "a", role: "system" })).toBe("system");
    expect(fragmentWireRole({ key: "a", role: "developer" })).toBe("system");
    expect(fragmentWireRole({ key: "a", role: "user" })).toBe("user");
  });

  it("rejects a role outside the snapshot contract before any request leaves", () => {
    const bogus = { key: "a", role: "assistant" } as unknown as Pick<CapturedContextFragment, "key" | "role">;
    try {
      fragmentWireRole(bogus);
      throw new Error("expected a rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(ModelProviderError);
      expect((error as ModelProviderError).failure).toMatchObject({ kind: "protocol", code: "unsupported_fragment_role" });
    }
  });

  describe("openai-chat (DeepSeek and other compatible servers)", () => {
    it("sends system fragments as system messages ahead of the conversation, in snapshot order", () => {
      const request = withFragments([fragment("rule:a", "system", 10), fragment("compaction_summary:x", "system", 1_000)]);
      const params = buildChatRequest("deepseek-chat", request, chat);
      expect(params["messages"]).toEqual([
        { role: "system", content: "rule:a text" },
        { role: "system", content: "compaction_summary:x text" },
        { role: "user", content: "Fix it" },
      ]);
    });

    it("never puts developer on the wire", () => {
      const params = buildChatRequest("deepseek-chat", withFragments([fragment("rule:a", "developer", 10)]), chat);
      expect(JSON.stringify(params)).not.toContain("\"developer\"");
      expect((params["messages"] as Array<{ role: string }>)[0]!.role).toBe("system");
    });

    it("keeps a user fragment as a user message placed before the conversation", () => {
      const params = buildChatRequest("deepseek-chat", withFragments([fragment("note", "user", 10)]), chat);
      expect((params["messages"] as Array<{ role: string }>).map(({ role }) => role)).toEqual(["user", "user"]);
    });

    it("keeps system content in the system role on a real SSE round trip", async () => {
      const bodies: string[] = [];
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          bodies.push(Buffer.concat(chunks).toString("utf8"));
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "c", choices: [{ delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\n`);
          res.end("data: [DONE]\n\n");
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const provider = new OpenAiChatModelProvider({
        id: "deepseek", model: "deepseek-chat",
        client: new OpenAiChatSdkClient({ apiKey: "sk-chat-fixture", baseUrl }),
        capabilities: { toolCalls: true },
      });
      const request = withFragments([fragment("rule:a", "developer", 10), fragment("rule:b", "system", 20)]);
      for await (const _event of provider.sample(request, new AbortController().signal)) { /* drain */ }
      const sent = JSON.parse(bodies[0]!) as { messages: Array<{ role: string; content: string }> };
      expect(sent.messages.slice(0, 2)).toEqual([
        { role: "system", content: "rule:a text" },
        { role: "system", content: "rule:b text" },
      ]);
      expect(bodies[0]).not.toContain("\"developer\"");
    });
  });

  describe("anthropic-messages", () => {
    it("joins system and developer fragments into the top-level system string in order", () => {
      const request = withFragments([fragment("rule:a", "developer", 10), fragment("rule:b", "system", 20)]);
      const params = buildMessagesRequest("claude-sonnet", request, messages);
      expect(params["system"]).toBe("rule:a text\n\nrule:b text");
      expect((params["messages"] as Array<{ role: string }>).map(({ role }) => role)).toEqual(["user"]);
    });

    it("never pushes a non-user/assistant role into the Messages array", () => {
      for (const role of ["system", "developer", "user"] as const) {
        const params = buildMessagesRequest("claude-sonnet", withFragments([fragment("f", role, 1)]), messages);
        const roles = (params["messages"] as Array<{ role: string }>).map((message) => message.role);
        expect(roles.every((value) => value === "user" || value === "assistant")).toBe(true);
        expect(JSON.stringify(params["messages"])).not.toContain("\"developer\"");
        expect(JSON.stringify(params["messages"])).not.toContain("\"system\"");
      }
    });

    it("sends a user fragment as a leading user turn, not as system", () => {
      const params = buildMessagesRequest("claude-sonnet", withFragments([fragment("note", "user", 1)]), messages);
      expect(params).not.toHaveProperty("system");
      expect((params["messages"] as Array<{ role: string; content: unknown }>)[0]).toEqual({
        role: "user",
        content: [{ type: "text", text: "note text" }],
      });
    });
  });

  it("leaves the Responses adapter untouched: it still forwards the stored role", () => {
    const request = withFragments([fragment("rule:a", "developer", 10)]);
    const body = buildOpenAiResponsesBody(request) as { input: Array<{ role?: string }> };
    expect(body.input[0]!.role).toBe("developer");
  });
});
