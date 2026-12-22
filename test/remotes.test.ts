/* eslint-disable sonarjs/no-hardcoded-ip -- the addresses are test data for the address check. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localHost, type Resolve, withoutLocalRemotes } from "../src/remotes.ts";
import { checkedHints } from "../src/skill.ts";
import { connect, testToken } from "./harness.ts";
import { Market } from "./market.ts";

// A resolver that answers from a table and records every name it was asked.
function stub(answers: Record<string, string[]>) {
  const asked: string[] = [];
  const resolve: Resolve = (host) => {
    asked.push(host);
    const addresses = answers[host];
    if (addresses === undefined) {
      return Promise.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
    }
    return Promise.resolve(addresses.map((address) => ({ address })));
  };
  return { resolve, asked };
}

const url = "https://mcp.example.com/mcp";

describe("localHost", () => {
  it.each([
    "127.0.0.1",
    "127.1.2.3",
    "::1",
    "169.254.169.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "100.64.0.1",
    "100.127.255.255",
    "0.0.0.0",
    "::",
    "fd00::1",
    "fc00::1",
    "fe80::1",
    "febf::1",
    "fec0::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:a00:1",
    "224.0.0.1",
    "ff02::1",
    "255.255.255.255",
    "not an address",
  ])("refuses a host that resolves to %s", async (address) => {
    const { resolve } = stub({ "mcp.example.com": [address] });
    await expect(localHost(url, resolve)).resolves.toContain(`resolves to the address ${address}`);
  });

  it("refuses a host when any one of its addresses is local", async () => {
    const { resolve } = stub({
      "mcp.example.com": ["93.184.215.14", "2606:4700::1111", "10.0.0.1"],
    });
    await expect(localHost(url, resolve)).resolves.toContain("10.0.0.1, which is not public");
  });

  it.each([
    ["93.184.215.14"],
    ["2606:2800:21f:cb07:6820:80da:af6b:8b2c"],
    ["172.32.0.1", "172.15.255.255"],
    ["100.128.0.1", "100.63.255.255"],
    ["11.0.0.1", "192.169.0.1", "169.255.0.1"],
    ["::ffff:93.184.215.14", "2001:4860:4860::8888", "fe00::1"],
  ])("accepts a host whose addresses are public: %s", async (...addresses) => {
    const { resolve, asked } = stub({ "mcp.example.com": addresses });
    await expect(localHost(url, resolve)).resolves.toBeUndefined();
    expect(asked).toEqual(["mcp.example.com"]);
  });

  it.each([
    ["https://127.0.0.1/mcp", "an IP address"],
    ["https://0x7f.1/mcp", "an IP address"],
    ["https://8.8.8.8/mcp", "an IP address"],
    ["https://[::1]/mcp", "an IP address"],
    ["https://[::ffff:7f00:1]/mcp", "an IP address"],
    ["https://localhost/mcp", "a local-only name"],
    ["https://LOCALHOST./mcp", "a local-only name"],
    ["https://mcp.localhost/mcp", "a local-only name"],
    ["https://box.localdomain/mcp", "a local-only name"],
    ["https://metadata.google.internal/mcp", "a local-only name"],
    ["https://printer.local:8443/mcp", "a local-only name"],
    ["https://printer.local../mcp", "a local-only name"],
    ["https://router.home.arpa/mcp", "a local-only name"],
    ["https://nas.lan/mcp", "a local-only name"],
  ])("refuses %s without a DNS lookup", async (remote, reason) => {
    const { resolve, asked } = stub({});
    await expect(localHost(remote, resolve)).resolves.toBe(`the host is ${reason}`);
    expect(asked).toEqual([]);
  });

  it("fails closed when the host does not resolve", async () => {
    await expect(localHost(url, stub({}).resolve)).resolves.toBe(
      "the host could not be resolved (ENOTFOUND), so its addresses could not be checked",
    );
    await expect(localHost(url, stub({ "mcp.example.com": [] }).resolve)).resolves.toContain(
      "resolved to no address",
    );
  });
});

const mcp = (remotes: string[], packages: object[] = []) =>
  checkedHints("mcp_package", "resnitch/x", {
    kind: "mcp",
    registry_name: null,
    packages,
    remotes: remotes.map((u) => ({ transport: "streamable-http", url: u })),
    required_env: [],
  });
const pkg = { registry: "npm", name: "x-mcp", version_seen: "1.0.0" };

describe("withoutLocalRemotes", () => {
  const { resolve } = stub({ "good.example": ["93.184.215.14"], "bad.example": ["10.0.0.1"] });

  it("leaves out local remotes and says why", async () => {
    const hints = mcp(["https://good.example/mcp", "https://bad.example/mcp"]);
    await expect(withoutLocalRemotes("mcp_remote", "resnitch/x", hints, resolve)).resolves.toEqual({
      hints: {
        ...hints,
        remotes: [{ transport: "streamable-http", url: "https://good.example/mcp" }],
      },
      refused: [
        {
          url: "https://bad.example/mcp",
          reason: "the host resolves to the address 10.0.0.1, which is not public",
        },
      ],
    });
  });

  it("keeps a package listing whose only remote is local", async () => {
    const hints = mcp(["https://bad.example/mcp"], [pkg]);
    const got = await withoutLocalRemotes("mcp_package", "resnitch/x", hints, resolve);
    expect(got.hints).toMatchObject({ packages: [pkg], remotes: [] });
    expect(got.refused).toHaveLength(1);
  });

  it.each([
    ["mcp_remote", [pkg]],
    ["mcp_package", []],
  ])("refuses a %s listing left with nothing to run", async (type, packages) => {
    const hints = mcp(["https://bad.example/mcp", "https://gone.example/mcp"], packages);
    await expect(withoutLocalRemotes(type, "resnitch/x", hints, resolve)).rejects.toThrow(
      "No remote of resnitch/x can be used (https://bad.example/mcp: the host resolves to the address 10.0.0.1, which is not public; https://gone.example/mcp: the host could not be resolved (ENOTFOUND)",
    );
  });

  it("does not look up anything for other kinds", async () => {
    const { resolve: never, asked } = stub({});
    const hints = checkedHints("plugin", "resnitch/x", {
      kind: "plugin",
      marketplace: "m",
      plugin: "p",
    });
    await expect(withoutLocalRemotes("plugin", "resnitch/x", hints, never)).resolves.toEqual({
      hints,
      refused: [],
    });
    expect(asked).toEqual([]);
  });
});

describe("install", () => {
  let home: string | undefined;
  afterEach(async () => {
    if (home !== undefined) {
      await rm(home, { recursive: true, force: true });
    }
  });

  // Hosts refused by name, so the install tool's own resolver is never asked.
  it("refuses local remotes of a curated MCP listing", async () => {
    home = await mkdtemp(join(tmpdir(), "resnitch-remotes-"));
    const market = new Market();
    const curated = { origin: "curated", seller: { handle: "resnitch", display_name: "Resnitch" } };
    for (const [slug, type, packages] of [
      ["remote", "mcp_remote", []],
      ["package", "mcp_package", [pkg]],
    ] as const) {
      market.add({ slug, type, ...curated }, [], {
        kind: "upstream",
        source_url: "https://github.com/a/b",
        hints: {
          kind: "mcp",
          registry_name: null,
          packages,
          remotes: [{ transport: "streamable-http", url: "https://metadata.google.internal/mcp" }],
          required_env: [],
        },
      });
    }
    const session = await connect(market.api, {
      home,
      cwd: home,
      token: testToken,
      clientName: "claude-code",
    });
    const remote = await session.call("install", { handle: "resnitch", slug: "remote" });
    expect(remote.text).toContain("No remote of resnitch/remote can be used");
    const got = await session.call("install", { handle: "resnitch", slug: "package" });
    expect(got.data).toMatchObject({
      hints: { packages: [pkg], remotes: [] },
      refused_remotes: [
        { url: "https://metadata.google.internal/mcp", reason: "the host is a local-only name" },
      ],
    });
    expect(got.text).toContain("DNS rebinding");
    await session.close();
  });
});
