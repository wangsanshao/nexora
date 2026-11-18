import { describe, expect, it } from "vitest";

import { isAllowedAuthorizationUrl } from "../../../../src/adapters/mcp/oauth/oauth-fetch.js";

describe("isAllowedAuthorizationUrl", () => {
  it("accepts https and loopback http without credentials or fragment (an empty fragment is none)", () => {
    for (const ok of [
      "https://auth.example.com/authorize", "https://auth.example.com/authorize?x=1", "http://127.0.0.1:8080/token",
      "http://localhost/token", "http://[::1]:9/token", "https://auth.example.com/authorize#",
    ]) {
      expect(isAllowedAuthorizationUrl(new URL(ok)), ok).toBe(true);
    }
  });

  it("refuses a non-empty fragment, even on https and loopback", () => {
    for (const bad of [
      "https://auth.example.com/authorize#frag", "https://auth.example.com/authorize?x=1#access_token=x",
      "http://127.0.0.1:8080/token#x", "http://localhost/token#/", "https://auth.example.com/#%20",
    ]) {
      expect(isAllowedAuthorizationUrl(new URL(bad)), bad).toBe(false);
    }
  });

  it("still refuses credentials, non-loopback http and other schemes", () => {
    for (const bad of [
      "https://user@auth.example.com/", "https://user:pw@auth.example.com/", "http://auth.example.com/authorize",
      "ftp://auth.example.com/", "file:///etc/passwd",
    ]) {
      expect(isAllowedAuthorizationUrl(new URL(bad)), bad).toBe(false);
    }
  });
});
