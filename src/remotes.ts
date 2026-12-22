import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { Hints } from "./skill.ts";

/** Every address a host name resolves to, as `dns.lookup` with `all: true` returns them. */
export type Resolve = (host: string) => Promise<readonly { address: string }[]>;

const systemResolve: Resolve = (host) => lookup(host, { all: true });

/** How long one host's lookup may take before the remote is refused. */
const lookupTimeout = 5000;
/** The most remotes one listing may name, so one listing cannot start many lookups. */
const maxRemotes = 20;

/* eslint-disable sonarjs/no-hardcoded-ip -- these are the ranges to refuse, not hosts to connect to. */
// IPv4 addresses a remote MCP server must not have. 198.18.0.0/15 (benchmarking)
// is left out on purpose: fake-IP proxies such as Clash and Surge answer every
// name from it, so refusing it would refuse every remote for their users.
const ipv4: [string, number][] = [
  ["0.0.0.0", 8], // this network, with the unspecified address
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, with cloud metadata services
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast, deprecated
  ["192.168.0.0", 16], // private
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, with broadcast
];
const ipv6: [string, number][] = [
  ["::", 96], // unspecified, loopback, and IPv4-compatible
  ["64:ff9b:1::", 48], // local-use NAT64
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["5f00::", 16], // SRv6 segment identifiers
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local, deprecated but still local
  ["ff00::", 8], // multicast
];
/* eslint-enable sonarjs/no-hardcoded-ip */
const local = new BlockList();
for (const [net, prefix] of ipv4) {
  // BlockList also matches the IPv4-mapped form (::ffff:a.b.c.d) of an IPv4 subnet.
  local.addSubnet(net, prefix, "ipv4");
  // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) addresses carry an IPv4 address,
  // so the same IPv4 subnets are refused inside them. The rest of 64:ff9b::/96
  // stays open: DNS64 networks reach every IPv4 host through it.
  const [a = 0, b = 0, c = 0, d = 0] = net.split(".").map(Number);
  const high = ((a << 8) | b).toString(16);
  const low = ((c << 8) | d).toString(16);
  local.addSubnet(`64:ff9b::${high}:${low}`, 96 + prefix, "ipv6");
  local.addSubnet(`2002:${high}:${low}::`, 16 + prefix, "ipv6");
}
for (const [net, prefix] of ipv6) {
  local.addSubnet(net, prefix, "ipv6");
}

// Names that only resolve on the user's own machine or network, as the API refuses them.
const localSuffixes = [".localhost", ".localdomain", ".internal", ".local", ".home.arpa", ".lan"];

/** The work's result, or a rejection with code ETIMEOUT after ms milliseconds. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error("timed out"), { code: "ETIMEOUT" }));
    }, ms);
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer);
    });
  });
}

/**
 * Why a remote MCP server's URL may not be used, or undefined when it is a
 * plain https URL whose host is a DNS name that resolves, now, only to public
 * addresses. The agent's client resolves the host again when it connects, so
 * this cannot stop DNS rebinding.
 */
export async function localHost(
  url: string,
  resolve: Resolve,
  timeout = lookupTimeout,
): Promise<string | undefined> {
  const parsed = new URL(url);
  if (parsed.username !== "" || parsed.password !== "") {
    return "the URL has a user name or password";
  }
  // Clients parse URLs differently ("https://a.example\@127.0.0.1/" is a.example
  // here and 127.0.0.1 for others), so only a URL already in normal form is used.
  if (parsed.href !== url) {
    return `the URL is not in normal form (${parsed.href})`;
  }
  let host = parsed.hostname;
  while (host.endsWith(".")) {
    host = host.slice(0, -1); // "printer.local." is "printer.local"
  }
  if (host.startsWith("[") || isIP(host) !== 0) {
    return "the host is an IP address";
  }
  if (host === "localhost" || localSuffixes.some((suffix) => host.endsWith(suffix))) {
    return "the host is a local-only name";
  }
  let addresses: readonly { address: string }[] = [];
  try {
    addresses = await within(resolve(host), timeout);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "an error";
    return `the host could not be resolved (${code}), so its addresses could not be checked`;
  }
  if (addresses.length === 0) {
    return "the host resolved to no address, so its addresses could not be checked";
  }
  for (const { address } of addresses) {
    const version = isIP(address);
    if (version === 0 || local.check(address, version === 6 ? "ipv6" : "ipv4")) {
      return `the host resolves to the address ${address}, which is not public`;
    }
  }
  return undefined;
}

export type RefusedRemote = { url: string; reason: string };

/**
 * The install facts without the remotes {@link localHost} refuses, and why each
 * was left out. Each host is looked up once. Throws when an MCP listing names
 * too many remotes or is left with nothing to run.
 */
export async function withoutLocalRemotes(
  type: string,
  ref: string,
  hints: Hints,
  resolve: Resolve = systemResolve,
): Promise<{ hints: Hints; refused: RefusedRemote[] }> {
  if (hints.kind !== "mcp") {
    return { hints, refused: [] };
  }
  if (hints.remotes.length > maxRemotes) {
    throw new Error(
      `The install facts of ${ref} name more than ${String(maxRemotes)} remotes; nothing to install. Report the listing to Resnitch.`,
    );
  }
  const lookups = new Map<string, ReturnType<Resolve>>();
  const once: Resolve = (host) => {
    const pending = lookups.get(host) ?? resolve(host);
    lookups.set(host, pending);
    return pending;
  };
  const reasons = await Promise.all(hints.remotes.map((r) => localHost(r.url, once)));
  const refused = hints.remotes.flatMap((r, i) => {
    const reason = reasons[i];
    return reason === undefined ? [] : [{ url: r.url, reason }];
  });
  const remotes = hints.remotes.filter((_, i) => reasons[i] === undefined);
  if (remotes.length === 0 && (type === "mcp_remote" || hints.packages.length === 0)) {
    const why = refused.map((r) => `${r.url}: ${r.reason}`).join("; ");
    throw new Error(
      `No remote of ${ref} can be used (${why}); nothing to install. Report the listing to Resnitch, or check the network and try again if a host could not be resolved.`,
    );
  }
  return { hints: { ...hints, remotes }, refused };
}
