import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { McpOAuthStore } from "../../../../src/adapters/mcp/oauth/oauth-store.js";
import { FakeOAuthWorld } from "../../../fixtures/mcp-oauth-fakes.js";
import { beginLogin, completeLogin, loginThroughSdk } from "../../../fixtures/mcp-oauth-login.js";

/**
 * Interactive-provider rules `mcp login` relies on: a login is always a fresh
 * authorization, and a dynamically registered client is only reused for the
 * redirect URI it was registered with.
 */

const worlds: FakeOAuthWorld[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(worlds.splice(0).map((world) => world.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(): Promise<{ world: FakeOAuthWorld; store: McpOAuthStore }> {
  const world = await FakeOAuthWorld.start();
  worlds.push(world);
  const root = mkdtempSync(path.join(tmpdir(), "nexora-oauth-redirect-"));
  roots.push(root);
  return { world, store: new McpOAuthStore({ directory: path.join(root, "mcp-oauth") }) };
}

const portA = "http://127.0.0.1:41001/callback";
const portB = "http://127.0.0.1:41002/callback";

describe("interactive provider", () => {
  it("starts a fresh authorization even when a valid login is saved, and keeps the old one until the new one completes", async () => {
    const { world, store } = await setup();
    const first = await loginThroughSdk(world, store);
    const before = store.read(first.key)!.tokens!;

    const again = await beginLogin(world, store);
    expect(again.authorizationUrl).toBeDefined();
    // Nothing was replaced yet: the saved login only changes when the exchange succeeds.
    expect(store.read(first.key)!.tokens).toEqual(before);

    await completeLogin(again);
    const after = store.read(first.key)!.tokens!;
    expect(after.accessToken).not.toBe(before.accessToken);
    expect(world.tokenRequests("authorization_code")).toHaveLength(2);
  });

  it("registers dynamically with exactly the redirect URI of this login", async () => {
    const { world, store } = await setup();
    const begun = await beginLogin(world, store, { redirectUrl: portA });
    const registration = JSON.parse(world.as.find((entry) => entry.path === "/register")!.body) as { redirect_uris: string[] };
    expect(registration.redirect_uris).toEqual([portA]);
    expect(begun.authorizationUrl?.searchParams.get("redirect_uri")).toBe(portA);
  });

  it("reuses a saved registration for the same redirect URI", async () => {
    const { world, store } = await setup();
    await loginThroughSdk(world, store, { redirectUrl: portA });
    await loginThroughSdk(world, store, { redirectUrl: portA });
    expect(world.registrations).toBe(1);
  });

  it("registers again when the saved registration names a different redirect URI, and the new client works end to end", async () => {
    const { world, store } = await setup();
    await loginThroughSdk(world, store, { redirectUrl: portA });
    const second = await loginThroughSdk(world, store, { redirectUrl: portB });

    expect(world.registrations).toBe(2);
    expect(world.registeredRedirects.get("dcr-client-1")).toEqual([portA]);
    expect(world.registeredRedirects.get("dcr-client-2")).toEqual([portB]);
    // The exchange used the new client and the new redirect URI (the fake checks both).
    const exchange = world.tokenRequests("authorization_code").at(-1)!;
    expect(exchange.form.get("client_id")).toBe("dcr-client-2");
    expect(exchange.form.get("redirect_uri")).toBe(portB);
    expect(store.read(second.key)!.clientInformation?.client_id).toBe("dcr-client-2");
  });

  it("a configured client id is never registered or replaced, whatever the port", async () => {
    const { world, store } = await setup();
    await loginThroughSdk(world, store, { redirectUrl: portA, clientId: "nexora-preregistered" });
    await loginThroughSdk(world, store, { redirectUrl: portB, clientId: "nexora-preregistered" });
    expect(world.registrations).toBe(0);
  });
});
