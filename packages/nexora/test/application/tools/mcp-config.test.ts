import { describe, expect, it } from "vitest";

import { parseJsonc } from "../../../src/adapters/config/jsonc.js";
import { parseConfigDocument } from "../../../src/application/config/schema.js";
import { McpConfigError, hasNetworkTransport, parseMcpConfig, spliceMcpServerIntoConfig, summarizeMcpServers } from "../../../src/application/tools/mcp-config.js";

const valid = {
  schemaVersion: 1,
  servers: [{ name: "fixture", command: "node", args: ["server.mjs"], readOnly: true }],
};

function code(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(McpConfigError);
    return (error as McpConfigError).code;
  }
  throw new Error("expected rejection");
}

describe("MCP configuration", () => {
  it("accepts a minimal explicit server and freezes the result", () => {
    const config = parseMcpConfig(valid);
    expect(config.servers).toHaveLength(1);
    expect(config.servers[0]).toMatchObject({
      name: "fixture",
      command: "node",
      args: ["server.mjs"],
      readOnly: true,
      timeoutMs: 30_000,
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.servers[0])).toBe(true);
  });

  it("defaults to a non-read-only server", () => {
    const config = parseMcpConfig({ schemaVersion: 1, servers: [{ name: "srv", command: "node" }] });
    expect(config.servers[0]).toMatchObject({ readOnly: false, args: [], env: {} });
  });

  it("rejects unknown fields, bad versions and shell-shaped input", () => {
    expect(code(() => parseMcpConfig({ ...valid, extra: true }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 2, servers: [] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ ...valid.servers[0], shell: true }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "Bad Name", command: "node" }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "a", command: "" }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "a", command: "node", readOnly: "yes" }] }))).toBe("mcp_config_invalid");
  });

  it("rejects duplicate names and oversized collections before spawning", () => {
    expect(code(() => parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "dup", command: "node" }, { name: "dup", command: "node" }],
    }))).toBe("mcp_config_invalid");

    const many = Array.from({ length: 9 }, (_, index) => ({ name: `s${index}`, command: "node" }));
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: many }))).toBe("mcp_config_limit_exceeded");
    expect(code(() => parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "a", command: "node", args: Array.from({ length: 33 }, () => "x") }],
    }))).toBe("mcp_config_limit_exceeded");
  });

  it("accepts HTTP servers and rejects unsafe endpoints", () => {
    const https = parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "remote", url: "https://mcp.example.com/mcp", headers: { authorization: "Bearer fixture" }, readOnly: true }],
    });
    expect(https.servers[0]).toMatchObject({
      kind: "http",
      url: "https://mcp.example.com/mcp",
      headers: { authorization: "Bearer fixture" },
      readOnly: true,
    });
    expect(hasNetworkTransport(https)).toBe(true);
    expect(hasNetworkTransport(parseMcpConfig(valid))).toBe(false);

    const loopback = parseMcpConfig({ schemaVersion: 1, servers: [{ name: "local", url: "http://127.0.0.1:8123/mcp" }] });
    expect(loopback.servers[0]).toMatchObject({ kind: "http" });

    for (const url of [
      "http://mcp.example.com/mcp", // plain http to a remote host
      "https://user:pass@mcp.example.com/mcp", // credentials in the URL
      "https://mcp.example.com/mcp#fragment",
      "ftp://mcp.example.com/mcp",
      "not a url",
    ]) {
      expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "remote", url }] }))).toBe("mcp_config_invalid");
    }

    expect(code(() => parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "remote", url: "https://mcp.example.com/mcp", command: "node" }],
    }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "remote", url: "https://mcp.example.com/mcp", args: ["x"] }],
    }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "remote", url: "https://mcp.example.com/mcp", headers: { authorization: "Bearer\r\nX: y" } }],
    }))).toBe("mcp_config_invalid");
  });

  it("validates the per-server tool allowlist", () => {
    const allowlisted = parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "srv", command: "node", tools: ["echo", "ns.tool:v1"] }],
    });
    expect(allowlisted.servers[0]).toMatchObject({ tools: ["echo", "ns.tool:v1"] });

    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "srv", command: "node", tools: [] }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "srv", command: "node", tools: ["dup", "dup"] }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "srv", command: "node", tools: ["bad name"] }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "srv", command: "node", tools: Array.from({ length: 65 }, (_, index) => `t${index}`) }],
    }))).toBe("mcp_config_limit_exceeded");
  });

  it("validates the per-server disabledTools list with the same constraints as tools", () => {
    const disabled = parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "srv", command: "node", disabledTools: ["echo", "ns.tool:v1"] }],
    });
    expect(disabled.servers[0]).toMatchObject({ disabledTools: ["echo", "ns.tool:v1"] });
    // Unset means nothing is disabled and the field is absent from the result.
    expect(parseMcpConfig(valid).servers[0]).not.toHaveProperty("disabledTools");

    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "srv", command: "node", disabledTools: [] }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "srv", command: "node", disabledTools: ["dup", "dup"] }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "srv", command: "node", disabledTools: ["bad name"] }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "srv", command: "node", disabledTools: Array.from({ length: 65 }, (_, index) => `t${index}`) }],
    }))).toBe("mcp_config_limit_exceeded");
    // stdio and http both accept the field.
    expect(parseMcpConfig({ schemaVersion: 1, servers: [{ name: "remote", url: "https://mcp.example.com/mcp", disabledTools: ["token"] }] }).servers[0])
      .toMatchObject({ disabledTools: ["token"] });
  });

  it("bounds the timeout", () => {
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "a", command: "node", timeoutMs: 10 }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "a", command: "node", timeoutMs: 120_001 }] }))).toBe("mcp_config_invalid");
  });

  it("accepts `type` as an alias for `kind` and folds it onto `kind`", () => {
    const http = parseMcpConfig({ schemaVersion: 1, servers: [{ name: "remote", type: "http", url: "https://mcp.example.com/mcp" }] });
    expect(http.servers[0]).toMatchObject({ kind: "http", url: "https://mcp.example.com/mcp" });
    expect(http.servers[0]).not.toHaveProperty("type");

    const stdio = parseMcpConfig({ schemaVersion: 1, servers: [{ name: "local", type: "stdio", command: "node" }] });
    expect(stdio.servers[0]).toMatchObject({ kind: "stdio", command: "node" });
    expect(stdio.servers[0]).not.toHaveProperty("type");
  });

  it("accepts `type` and `kind` together when they agree", () => {
    const config = parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "local", type: "stdio", kind: "stdio", command: "node" }],
    });
    expect(config.servers[0]).toMatchObject({ kind: "stdio", command: "node" });
  });

  it("rejects `type` and `kind` together when they disagree, and `type` that contradicts the transport", () => {
    expect(code(() => parseMcpConfig({
      schemaVersion: 1,
      servers: [{ name: "local", type: "stdio", kind: "http", command: "node" }],
    }))).toBe("mcp_config_invalid");
    // `type` must still match what `command`/`url` imply.
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "local", type: "http", command: "node" }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "remote", type: "stdio", url: "https://mcp.example.com/mcp" }] }))).toBe("mcp_config_invalid");
  });

  it("rejects an unknown `type` value", () => {
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "local", type: "sse", command: "node" }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "remote", type: "streamable-http", url: "https://mcp.example.com/mcp" }] }))).toBe("mcp_config_invalid");
  });

  describe("oauth auth block", () => {
    const remote = { name: "remote", url: "https://mcp.example.com/mcp" };

    it("accepts a closed auth block on an HTTP server and freezes it", () => {
      const config = parseMcpConfig({
        schemaVersion: 1,
        servers: [{ ...remote, auth: { type: "oauth", clientId: "nexora-cli", scope: "read write", callbackPort: 8123 } }],
      });
      const server = config.servers[0]!;
      expect(server).toMatchObject({ kind: "http", auth: { type: "oauth", clientId: "nexora-cli", scope: "read write", callbackPort: 8123 } });
      expect(Object.isFrozen((server as { auth: object }).auth)).toBe(true);
      // Re-parsing a normalised document (layered config does this) is a no-op.
      expect(parseMcpConfig(JSON.parse(JSON.stringify(config)))).toEqual(config);
      expect(parseMcpConfig({ schemaVersion: 1, servers: [{ ...remote, auth: { type: "oauth" } }] }).servers[0])
        .toMatchObject({ auth: { type: "oauth" } });
    });

    it("rejects unknown keys, other types and out-of-range values", () => {
      for (const auth of [
        { type: "basic" }, {}, { type: "oauth", clientSecret: "x" }, { type: "oauth", clientId: "" },
        { type: "oauth", clientId: "has space" }, { type: "oauth", scope: "a  b" }, { type: "oauth", scope: "a\"b" },
        { type: "oauth", callbackPort: 80 }, { type: "oauth", callbackPort: 70_000 }, { type: "oauth", callbackPort: 8123.5 },
        "oauth", null, [],
      ]) {
        expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ ...remote, auth }] }))).toBe("mcp_config_invalid");
      }
    });

    it("rejects auth together with an Authorization header, whatever its case", () => {
      for (const name of ["Authorization", "authorization", "AUTHORIZATION"]) {
        expect(code(() => parseMcpConfig({
          schemaVersion: 1,
          servers: [{ ...remote, headers: { [name]: "Bearer static" }, auth: { type: "oauth" } }],
        }))).toBe("mcp_config_invalid");
      }
      // Other headers are fine.
      expect(parseMcpConfig({
        schemaVersion: 1,
        servers: [{ ...remote, headers: { "X-Team": "a" }, auth: { type: "oauth" } }],
      }).servers).toHaveLength(1);
    });

    it("does not allow auth on a stdio server", () => {
      expect(code(() => parseMcpConfig({
        schemaVersion: 1,
        servers: [{ name: "local", command: "node", auth: { type: "oauth" } }],
      }))).toBe("mcp_config_invalid");
    });

    it("summarises auth without any secret and only reports a status the caller computed", () => {
      const config = parseMcpConfig({
        schemaVersion: 1,
        servers: [{ ...remote, auth: { type: "oauth", clientId: "nexora-cli", scope: "read" } }, { name: "plain", url: "https://p.example.com/mcp" }],
      });
      expect(summarizeMcpServers(config.servers)[0]).toEqual({
        name: "remote", kind: "http", readOnly: false, timeoutMs: 30_000, tools: "all",
        headerNames: [], auth: "oauth", clientId: "nexora-cli", scope: "read",
      });
      const withStatus = summarizeMcpServers(config.servers, (server) => server.kind === "http" && server.auth !== undefined ? "needs-login" : "none");
      expect(withStatus.map((entry) => entry["authStatus"])).toEqual(["needs-login", "none"]);
    });
  });

  describe("write-back splice", () => {
    const servers = (text: string): unknown => parseConfigDocument(parseJsonc(text)).mcp?.servers;

    it("appends a server and keeps every other byte (fields, comments, unrelated servers)", () => {
      const text = `{
  // operator note
  "schemaVersion": 1,
  "allowMcpNetwork": true,
  "mcp": {
    "servers": [
      { "name": "a", "command": "node" }
    ]
  }
}`;
      const result = spliceMcpServerIntoConfig(text, "b", { name: "b", url: "https://b.example.com/mcp" });
      expect(result).toContain("// operator note");
      expect(result).toContain('"allowMcpNetwork": true');
      expect(result).toContain('{ "name": "a", "command": "node" }');
      expect(result).toContain('{"name":"b","url":"https://b.example.com/mcp"}');
      expect(servers(result)).toHaveLength(2);
      expect((servers(result) as Array<{ name: string }>).map((server) => server.name)).toEqual(["a", "b"]);
    });

    it("overwrites an existing server by name, leaving its neighbours byte for byte", () => {
      const text = `{ "schemaVersion": 1, "mcp": { "servers": [ { "name": "a", "command": "one" }, { "name": "b", "command": "two" } ] } }`;
      const result = spliceMcpServerIntoConfig(text, "a", { name: "a", url: "https://a.example.com/mcp" });
      expect(result).toContain('{ "name": "b", "command": "two" }');
      expect(result).toContain('{"name":"a","url":"https://a.example.com/mcp"}');
      expect(result).not.toContain('"command": "one"');
      expect(servers(result)).toHaveLength(2);
    });

    it("inserts an mcp key when the document has none", () => {
      const result = spliceMcpServerIntoConfig('{ "schemaVersion": 1, "allowMcpNetwork": true }', "x", { name: "x", command: "node" });
      expect(result).toContain('"allowMcpNetwork": true');
      expect(result).toContain('"mcp": {"servers": [{"name":"x","command":"node"}]}');
      expect(servers(result)).toHaveLength(1);
    });

    it("handles a minimal document and a trailing comma in the array", () => {
      const fresh = spliceMcpServerIntoConfig('{ "schemaVersion": 1 }\n', "x", { name: "x", command: "node" });
      expect(fresh.endsWith("\n")).toBe(true);
      expect(servers(fresh)).toHaveLength(1);

      const trailing = spliceMcpServerIntoConfig('{ "schemaVersion": 1, "mcp": { "servers": [ { "name": "a", "command": "one" }, ] } }', "b", { name: "b", command: "two" });
      expect(servers(trailing)).toHaveLength(2);
    });

    it("rejects malformed JSONC and a non-object document", () => {
      expect(code(() => spliceMcpServerIntoConfig("{ not json", "x", { name: "x", command: "node" }))).toBe("mcp_config_invalid");
      expect(code(() => spliceMcpServerIntoConfig("[1, 2]", "x", { name: "x", command: "node" }))).toBe("mcp_config_invalid");
    });
  });
});
