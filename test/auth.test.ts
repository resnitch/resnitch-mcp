import { mkdtemp, rm } from "node:fs/promises";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../src/api.ts";
import { apiToken, login, logout, storedToken } from "../src/auth/login.ts";
import { clientMetadataUrl } from "../src/auth/oauth.ts";
import { createStore } from "../src/auth/store.ts";
import { FakeApi, FakeAuth, fail, libraryEntry, listMeta, ok } from "./fake-api.ts";
import { memoryVault, testToken } from "./harness.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "resnitch-auth-"));
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

/** Two hours pass, so every access token has expired. */
function later() {
  vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
}

function setup() {
  const fake = new FakeApi();
  const auth = new FakeAuth(fake);
  const vault = memoryVault();
  const store = createStore({ home, vault, warn: () => undefined });
  const lines: string[] = [];
  const opened: string[] = [];
  const pages: Promise<Response>[] = [];
  const deps = {
    apiUrl: auth.origin,
    store,
    fetch: fake.fetch,
    log: (line: string) => lines.push(line),
    open: (url: string) => {
      opened.push(url);
      pages.push(auth.approve(url));
    },
  };
  fake.on("GET", /^\/api\/v1\/library$/, (request) =>
    auth.live(request.headers.get("authorization")?.slice("Bearer ".length) ?? "")
      ? ok([libraryEntry()], listMeta(1, 50, 0))
      : fail(401, "Unauthorized"),
  );
  const tokenRequests = () =>
    fake.requests.filter((r) => new URL(r.url).pathname === "/oauth/token").length;
  return { fake, auth, vault, store, deps, lines, opened, pages, tokenRequests };
}

describe("login", () => {
  it("signs in with the client metadata document, PKCE, state and the API as resource", async () => {
    const t = setup();
    const listen = vi.spyOn(Server.prototype, "listen");
    await login(t.deps);
    // A port the system picks, which no other machine can reach.
    expect(listen.mock.calls[0]?.slice(0, 2)).toEqual([0, "127.0.0.1"]);
    listen.mockRestore();
    const q = new URL(t.opened[0] ?? "").searchParams;
    expect(Object.fromEntries(q)).toMatchObject({
      response_type: "code",
      client_id: clientMetadataUrl,
      code_challenge_method: "S256",
      scope: "library:read library:write",
      resource: "https://api.test",
    });
    expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(q.get("state")).toHaveLength(43);
    expect(q.get("code_challenge")).toHaveLength(43);
    const page = await t.pages[0];
    expect(page?.status).toBe(200);
    expect(await page?.text()).toContain("Signed in");
    expect(await t.store.load("https://api.test")).toMatchObject({
      clientId: clientMetadataUrl,
      accessToken: "rsn_oat_2",
      refreshToken: "rsn_ort_2",
    });
    expect(t.vault.items.has("https://api.test")).toBe(true);
    expect(t.lines.join("\n")).toContain(t.opened[0]);
    expect(t.auth.registered).toEqual([]);
  });

  it("registers a client when the server does not fetch metadata documents", async () => {
    const t = setup();
    t.auth.metadata.client_id_metadata_document_supported = false;
    await login(t.deps);
    expect(t.auth.registered).toEqual([
      expect.objectContaining({
        redirect_uris: ["http://127.0.0.1/callback"],
        token_endpoint_auth_method: "none",
      }),
    ]);
    expect((await t.store.load("https://api.test"))?.clientId).toBe("rsn_client_registered");
  });

  it("refuses metadata that names another origin, before opening the browser", async () => {
    for (const [key, value] of [
      ["token_endpoint", "https://evil.test/oauth/token"],
      ["authorization_endpoint", "http://api.test/oauth/authorize"],
      ["issuer", "https://evil.test"],
    ] as const) {
      const t = setup();
      t.auth.metadata[key] = value;
      await expect(login(t.deps)).rejects.toThrow(/another origin/);
      expect(t.opened).toEqual([]);
    }
  });

  it("refuses a server without S256", async () => {
    const t = setup();
    t.auth.metadata.code_challenge_methods_supported = ["plain"];
    await expect(login(t.deps)).rejects.toThrow(/S256/);
  });

  it("ignores a callback with another state, then takes the right one", async () => {
    const t = setup();
    const statuses: number[] = [];
    await login({
      ...t.deps,
      open: (url) => {
        const back = new URL(new URL(url).searchParams.get("redirect_uri") ?? "");
        back.search = "state=guessed&code=stolen";
        t.pages.push(
          globalThis.fetch(back).then((r) => {
            statuses.push(r.status);
            return t.auth.approve(url);
          }),
        );
      },
    });
    expect(statuses).toEqual([400]);
    expect(await t.store.load("https://api.test")).toBeDefined();
  });

  it("rejects a response from another issuer, and a denial", async () => {
    for (const [extra, message] of [
      [{ iss: "https://evil.test" }, /did not come from/],
      [{ error: "access_denied" }, /denied/],
    ] as const) {
      const t = setup();
      t.auth.extra = extra;
      await expect(login(t.deps)).rejects.toThrow(message);
      expect(await t.store.load("https://api.test")).toBeUndefined();
    }
  });

  it("requires iss when the server promises it", async () => {
    const t = setup();
    const url = new URL("https://x/?code=c&state=s");
    const { codeOf } = await import("../src/auth/oauth.ts");
    const meta = { ...t.auth.metadata } as Parameters<typeof codeOf>[0];
    expect(() => codeOf(meta, url.searchParams)).toThrow(/did not come from/);
    expect(
      codeOf({ ...meta, authorization_response_iss_parameter_supported: false }, url.searchParams),
    ).toBe("c");
  });

  it("gives up when the browser never comes back", async () => {
    const t = setup();
    await expect(login({ ...t.deps, open: () => undefined, timeoutMs: 50 })).rejects.toThrow(
      /Timed out/,
    );
  });

  it("revokes the sign-in it replaces", async () => {
    const t = setup();
    await login(t.deps);
    await login(t.deps);
    expect([...t.auth.revokedGrants]).toEqual([1]);
    expect((await t.store.load("https://api.test"))?.refreshToken).toBe("rsn_ort_4");
  });
});

describe("storedToken", () => {
  it("refreshes an expired access token and keeps the rotated refresh token", async () => {
    const t = setup();
    await login(t.deps);
    const api = createApi({
      apiUrl: t.auth.origin,
      token: storedToken(t.deps),
      fetch: t.fake.fetch,
    });
    expect((await api.library({})).items).toHaveLength(1);
    expect(t.tokenRequests()).toBe(1);
    later();
    const fresh = storedToken(t.deps);
    const tokens = await Promise.all([fresh(), fresh(), fresh()]);
    expect(new Set(tokens)).toEqual(new Set(["rsn_oat_3"]));
    expect(t.tokenRequests()).toBe(2);
    expect((await t.store.load(t.auth.origin))?.refreshToken).toBe("rsn_ort_3");
    expect((await api.library({})).items).toHaveLength(1);
  });

  it("refreshes with the token another process saved, so the grant is not revoked", async () => {
    const t = setup();
    await login(t.deps);
    const first = storedToken(t.deps);
    const second = storedToken(t.deps);
    later();
    expect(await first()).toBe("rsn_oat_3");
    expect(await second()).toBe("rsn_oat_3");
    later();
    expect(await second()).toBe("rsn_oat_4");
    expect(await first()).toBe("rsn_oat_4");
    expect(t.tokenRequests()).toBe(3);
    expect(t.auth.revokedGrants.size).toBe(0);
  });

  it("uses a new sign-in at once in a server that already runs, and none after logout", async () => {
    const t = setup();
    await login(t.deps);
    const running = storedToken(t.deps);
    expect(t.auth.live((await running()) ?? "")).toBe(true);
    // Another terminal signs in again, which revokes the tokens the server used.
    await login(t.deps);
    expect(t.auth.live((await running()) ?? "")).toBe(true);
    await logout(t.deps);
    expect(await running()).toBeUndefined();
  });

  it("asks to sign in again when the grant has ended", async () => {
    const t = setup();
    await login(t.deps);
    later();
    t.auth.revokedGrants.add(1);
    await expect(storedToken(t.deps)()).rejects.toThrow(/npx @resnitch\/mcp login/);
  });

  it("is undefined when nobody signed in, and the API asks to sign in", async () => {
    const t = setup();
    expect(await storedToken(t.deps)()).toBeUndefined();
    const api = createApi({
      apiUrl: t.auth.origin,
      token: storedToken(t.deps),
      fetch: t.fake.fetch,
    });
    await expect(api.library({})).rejects.toThrow(/npx @resnitch\/mcp login/);
  });

  it("loses to RESNITCH_TOKEN, which never reads the store", () => {
    const t = setup();
    expect(apiToken(testToken, t.deps)).toBe(testToken);
    expect(typeof apiToken(undefined, t.deps)).toBe("function");
    expect(t.vault.reads).toBe(0);
  });
});

describe("logout", () => {
  it("revokes the sign-in and forgets it", async () => {
    const t = setup();
    await login(t.deps);
    await logout(t.deps);
    expect([...t.auth.revokedGrants]).toEqual([1]);
    expect(await t.store.load(t.auth.origin)).toBeUndefined();
    expect(t.lines.at(-1)).toBe("Signed out of https://api.test.");
    await logout(t.deps);
    expect(t.lines.at(-1)).toBe("Not signed in to https://api.test.");
  });

  it("waits for a refresh in another process, so that one cannot save the sign-in again", async () => {
    const t = setup();
    await login(t.deps);
    const refreshing = t.store.withLock(t.auth.origin, async () => {
      const saved = await t.store.load(t.auth.origin);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await t.store.save(t.auth.origin, saved ?? expect.fail("not signed in"));
    });
    await Promise.all([refreshing, logout(t.deps)]);
    expect(await t.store.load(t.auth.origin)).toBeUndefined();
  });

  it("forgets the sign-in even when the API cannot revoke it", async () => {
    const t = setup();
    await login(t.deps);
    t.fake.on("POST", /^\/oauth\/revoke$/, () =>
      Response.json({ error: "server_error" }, { status: 500 }),
    );
    await expect(logout(t.deps)).rejects.toThrow(/did not revoke/);
    expect(await t.store.load(t.auth.origin)).toBeUndefined();
  });
});
