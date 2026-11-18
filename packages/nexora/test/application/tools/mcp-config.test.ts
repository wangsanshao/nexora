import { describe, expect, it } from "vitest";

import { McpConfigError, hasNetworkTransport, parseMcpConfig, summarizeMcpServers } from "../../../src/application/tools/mcp-config.js";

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

  it("bounds the timeout", () => {
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "a", command: "node", timeoutMs: 10 }] }))).toBe("mcp_config_invalid");
    expect(code(() => parseMcpConfig({ schemaVersion: 1, servers: [{ name: "a", command: "node", timeoutMs: 120_001 }] }))).toBe("mcp_config_invalid");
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
});
