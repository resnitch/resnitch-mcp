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
    "192.0.0.8",
    "192.0.2.1",
    "192.88.99.1",
    "198.51.100.1",
    "203.0.113.1",
    "::127.0.0.1",
    "::a00:1",
    "64:ff9b:1::1",
    "100::1",
    "2001::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:db8::1",
    "5f00::1",
    // NAT64 and 6to4 addresses that carry a refused IPv4 address.
    "64:ff9b::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::c0a8:101",
    "2002:a00:1::1",
    "2002:7f00:1::",
    "2002:c0a8:101:1::1",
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
    // Fake-IP proxies (Clash, Surge) answer every name from 198.18.0.0/15.
    ["198.18.0.1", "198.19.255.255"],
    ["192.0.1.1", "192.0.3.1", "198.51.101.1", "203.0.114.1"],
    // NAT64 and 6to4 addresses that carry a public IPv4 address.
    ["64:ff9b::808:808", "64:ff9b::93.184.215.14", "2002:808:808::1"],
  ])("accepts a host whose addresses are public: %s", async (...addresses) => {
    const { resolve, asked } = stub({ "mcp.example.com": addresses });
    await expect(localHost(url, resolve)).resolves.toBeUndefined();
    expect(asked).toEqual(["mcp.example.com"]);
  });

  it.each([
    ["https://127.0.0.1/mcp", "the host is an IP address"],
    ["https://0x7f.1/mcp", "the URL is not in normal form (https://127.0.0.1/mcp)"],
    ["https://8.8.8.8/mcp", "the host is an IP address"],
    ["https://[::1]/mcp", "the host is an IP address"],
    ["https://[::ffff:7f00:1]/mcp", "the host is an IP address"],
    ["https://localhost/mcp", "the host is a local-only name"],
    ["https://localhost./mcp", "the host is a local-only name"],
    ["https://mcp.localhost/mcp", "the host is a local-only name"],
    ["https://box.localdomain/mcp", "the host is a local-only name"],
    ["https://metadata.google.internal/mcp", "the host is a local-only name"],
    ["https://printer.local:8443/mcp", "the host is a local-only name"],
    ["https://printer.local../mcp", "the host is a local-only name"],
    ["https://router.home.arpa/mcp", "the host is a local-only name"],
    ["https://nas.lan/mcp", "the host is a local-only name"],
    // A host other clients read differently, or a misleading user name.
    [
      "https://public.example\\@127.0.0.1/mcp",
      "the URL is not in normal form (https://public.example/@127.0.0.1/mcp)",
    ],
    ["https://mcp.github.com@evil.example/mcp", "the URL has a user name or password"],
    ["https://LOCALHOST./mcp", "the URL is not in normal form (https://localhost./mcp)"],
    ["https://mcp.example.com", "the URL is not in normal form (https://mcp.example.com/)"],
    [
      "https://mcp.example.com:443/mcp",
      "the URL is not in normal form (https://mcp.example.com/mcp)",
    ],
  ])("refuses %s without a DNS lookup", async (remote, reason) => {
    const { resolve, asked } = stub({});
    await expect(localHost(remote, resolve)).resolves.toBe(reason);
    expect(asked).toEqual([]);
  });

  it("refuses a URL with a password without a DNS lookup", async () => {
    // Built here, because a URL literal with a password reads as a leaked credential to secret scanners.
    const remote = new URL(url);
    remote.password = "not-a-secret";
    const { resolve, asked } = stub({});
    await expect(localHost(remote.href, resolve)).resolves.toBe(
      "the URL has a user name or password",
    );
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

  it("fails closed when the lookup takes too long", async () => {
    const hang: Resolve = () => new Promise(() => undefined);
    await expect(localHost(url, hang, 10)).resolves.toBe(
      "the host could not be resolved (ETIMEOUT), so its addresses could not be checked",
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

  it("looks up each host once", async () => {
    const { resolve: counted, asked } = stub({ "good.example": ["93.184.215.14"] });
    const hints = mcp([
      "https://good.example/mcp",
      "https://good.example/sse",
      "https://good.example./mcp",
    ]);
    const got = await withoutLocalRemotes("mcp_remote", "resnitch/x", hints, counted);
    expect(got.refused).toEqual([]);
    expect(asked).toEqual(["good.example"]);
  });

  it("refuses a listing with more than 20 remotes before any lookup", async () => {
    const { resolve: counted, asked } = stub({});
    const urls = Array.from({ length: 21 }, (_, i) => `https://h${String(i)}.example/mcp`);
    await expect(
      withoutLocalRemotes("mcp_remote", "resnitch/x", mcp(urls), counted),
    ).rejects.toThrow("name more than 20 remotes");
    expect(asked).toEqual([]);
    await expect(
      withoutLocalRemotes("mcp_remote", "resnitch/x", mcp(urls.slice(1)), counted),
    ).rejects.toThrow("No remote of resnitch/x can be used");
    expect(asked).toHaveLength(20);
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
