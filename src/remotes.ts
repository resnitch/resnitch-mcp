import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { Hints } from "./skill.ts";

/** Every address a host name resolves to, as `dns.lookup` with `all: true` returns them. */
export type Resolve = (host: string) => Promise<readonly { address: string }[]>;

const systemResolve: Resolve = (host) => lookup(host, { all: true });

// Addresses a remote MCP server must not have. BlockList also matches the
// IPv4-mapped IPv6 form (::ffff:a.b.c.d) of each IPv4 subnet.
/* eslint-disable sonarjs/no-hardcoded-ip -- these are the ranges to refuse, not hosts to connect to. */
const local = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // this network, with the unspecified address
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, with cloud metadata services
  ["172.16.0.0", 12], // private
  ["192.168.0.0", 16], // private
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, with broadcast
] as const) {
  local.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local, deprecated but still local
  ["ff00::", 8], // multicast
] as const) {
  local.addSubnet(net, prefix, "ipv6");
}
/* eslint-enable sonarjs/no-hardcoded-ip */

// Names that only resolve on the user's own machine or network, as the API refuses them.
const localSuffixes = [".localhost", ".localdomain", ".internal", ".local", ".home.arpa", ".lan"];

/**
 * Why a remote MCP server's URL may not be used, or undefined when its host is
 * a DNS name that resolves, now, only to public addresses. The agent's client
 * resolves the host again when it connects, so this cannot stop DNS rebinding.
 */
export async function localHost(url: string, resolve: Resolve): Promise<string | undefined> {
  let host = new URL(url).hostname;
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
    addresses = await resolve(host);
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
 * was left out. Throws when an MCP listing is left with nothing to run.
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
  const reasons = await Promise.all(hints.remotes.map((r) => localHost(r.url, resolve)));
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
