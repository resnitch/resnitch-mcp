import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { Api, LibraryEntry } from "../api.ts";
import { type ClientId, clientId, clientIds } from "../clients.ts";
import { type InstallRecord, readManifest } from "../manifest.ts";
import { json, untrusted } from "../result.ts";

const clientInput = z.object({
  client: clientId.optional().describe("One client's installs; all clients when omitted"),
});

type Installed = InstallRecord & { client: ClientId };

export async function installedFor(
  home: string,
  client: ClientId | undefined,
): Promise<Installed[]> {
  const clients = client === undefined ? clientIds : [client];
  const lists = await Promise.all(
    clients.map(async (id) =>
      (await readManifest(home, id)).map((record) => ({ ...record, client: id })),
    ),
  );
  return lists.flat();
}

export function registerInstalledTools(server: McpServer, api: Api, home: string): void {
  server.registerTool(
    "list_installed",
    {
      title: "List installed Resnitch items",
      description:
        "List what this server installed, per client: listing, version, sha256, scope and folder. Reads the local manifests only.",
      inputSchema: clientInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ client }) => {
      const installs = await installedFor(home, client);
      return json({
        installs: installs.map((record) => ({
          client: record.client,
          handle: record.handle,
          slug: record.slug,
          type: record.type,
          semver: record.semver,
          sha256: record.sha256,
          scope: record.scope,
          path: record.path,
          files: Object.keys(record.files).length,
          installed_at: record.installed_at,
        })),
      });
    },
  );

  server.registerTool(
    "check_updates",
    {
      title: "Check installed Resnitch items for updates",
      description:
        "Compare installed items with the newest approved version in the user's library. Reports updates with the new version's changelog, written by the seller, and its scan result; installs nothing. Needs a sign-in (`npx @resnitch/mcp login`) or RESNITCH_TOKEN with library:read.",
      inputSchema: clientInput,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ client }) => {
      const installs = await installedFor(home, client);
      if (installs.length === 0) {
        return json({ updates: [], note: "Nothing is installed through Resnitch." });
      }
      const library = new Map((await api.allLibrary()).map((entry) => [entry.id, entry]));
      return json({
        notice: untrusted,
        updates: installs.map((record) => ({
          client: record.client,
          handle: record.handle,
          slug: record.slug,
          installed: record.semver,
          ...status(record, library.get(record.entry_id)),
        })),
        note: `Updates are never automatic. Show them to the user, with the changelog and scan, and run update only for those they confirm. ${scanMeaning} A changelog longer than ${String(changelogCap)} characters is cut and marked changelog_truncated; update with dry_run shows it in full.`,
      });
    },
  );
}

function status(record: InstallRecord, entry: LibraryEntry | undefined) {
  if (entry === undefined) {
    return { status: "not_in_library" as const };
  }
  const latest = entry.latest_version;
  if (latest === null) {
    return { status: "no_approved_version" as const };
  }
  if (latest.id === record.version_id) {
    return { status: "up_to_date" as const };
  }
  return {
    status: "update_available" as const,
    latest: latest.semver,
    latest_sha256: latest.sha256,
    ...about(latest),
    ...cut(latest.changelog),
  };
}

// One long changelog must not push the other updates past a client's limit on
// tool results.
const changelogCap = 1000;

/** The changelog cut at changelogCap UTF-16 units, or nothing when it fits. */
function cut(changelog: string | null | undefined) {
  if (changelog == null || changelog.length <= changelogCap) {
    return {};
  }
  // A cut through a surrogate pair leaves U+FFFD rather than half a pair.
  return { changelog: changelog.slice(0, changelogCap).toWellFormed(), changelog_truncated: true };
}

/** What the scan values mean, as the API describes result. */
export const scanMeaning =
  "scan.result is clean when the scan made no CAUTION recommendation and found nothing above MEDIUM (it may still have lower findings), or flagged when it asked the reviewer to look closely and the reviewer approved the version after that; scan is null when no finished scan is recorded, and missing when the API sent no scan this server can read. Without a scan the result is unknown, not clean.";

/**
 * The changelog (seller text, untrusted) and scan of the version an update
 * installs, each left out when the API does not send it (before
 * resnitch-api#272) or sends a value this server cannot read.
 */
export function about(latest: LibraryEntry["latest_version"]) {
  return { changelog: latest?.changelog, scan: latest?.scan };
}
