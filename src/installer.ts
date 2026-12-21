import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import {
  CLIENT_INFO_META_KEY,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import type { Api, Download, LibraryEntry } from "./api.ts";
import { type ClientId, clientIds, type Scope, skillsFolder } from "./clients.ts";
import { cleanWork, refuseSymlinks } from "./files.ts";
import type { InstallRecord, WrittenFiles } from "./manifest.ts";
import { readZip } from "./zip.ts";

// The steps install, update and uninstall share: where to write, what to
// download and check, and what to record.

export type Fetched = { files: Map<string, Buffer>; link: Download };

/** The skills folder for a call, checked; and its real path, which results report. */
export async function resolveRoot(
  client: ClientId,
  scope: Scope,
  home: string,
  projectDir: string,
): Promise<{ root: string; realRoot: string; guard: () => Promise<void> }> {
  const root = skillsFolder(client, scope, home, projectDir);
  const guard = () => guardRoot(scope, projectDir, root);
  await guard();
  return { root, realRoot: await realpath(root).catch(() => root), guard };
}

// The user owns their home folder and may link the skills folder elsewhere;
// inside a project, a symlink could point the install anywhere. Run again right
// before writing, since a download can take a while.
async function guardRoot(scope: Scope, projectDir: string, root: string): Promise<void> {
  if (scope === "project") {
    await refuseSymlinks(projectDir, root);
  }
}

/** The approved version a library entry installs from; throws when there is none to install. */
export function approvedVersion(entry: LibraryEntry): { version_id: string; sha256: string } {
  if (entry.install?.kind !== "artifact") {
    throw new Error(
      `${entry.listing.seller.handle}/${entry.listing.slug} has no approved version yet.`,
    );
  }
  if (entry.listing.type !== "skill") {
    throw new Error(
      `Installing ${entry.listing.type} listings is not supported yet; only skills are.`,
    );
  }
  return entry.install;
}

/** Downloads the entry's approved zip, checks it, and reads it in memory. */
export async function fetchVersion(api: Api, entry: LibraryEntry): Promise<Fetched> {
  const version = approvedVersion(entry);
  const link = await api.download(entry.id, version.version_id);
  if (link.sha256 !== version.sha256 || link.version_id !== version.version_id) {
    throw new Error(
      `The API named two different zips for ${entry.listing.seller.handle}/${entry.listing.slug}; nothing was installed.`,
    );
  }
  const files = readZip(await api.fetchArtifact(link.url, link.sha256));
  return { files, link };
}

/** Removes work folders a crashed server left next to the skills folders it writes to. */
export async function cleanLeftovers(home: string, cwd: string): Promise<string[]> {
  const dirs = new Set<string>();
  for (const client of clientIds) {
    for (const scope of ["user", "project"] as const) {
      const where = await resolveRoot(client, scope, home, cwd).catch(() => null);
      if (where !== null) {
        dirs.add(dirname(where.realRoot));
      }
    }
  }
  const removed = await Promise.all([...dirs].map((dir) => cleanWork(dir)));
  return removed.flat();
}

export function installRecord(
  entry: LibraryEntry,
  fetched: Fetched,
  where: { scope: Scope; path: string },
  files: WrittenFiles,
): InstallRecord {
  return {
    handle: entry.listing.seller.handle,
    slug: entry.listing.slug,
    type: entry.listing.type,
    listing_id: entry.listing.id,
    entry_id: entry.id,
    version_id: fetched.link.version_id,
    semver: fetched.link.semver,
    sha256: fetched.link.sha256,
    scope: where.scope,
    path: where.path,
    files,
    installed_at: new Date().toISOString(),
  };
}

const implementation = z.object({ name: z.string() });

/** The client's name: from the request on 2026-07-28 connections, else from initialize. */
export function clientName(server: McpServer, ctx: ServerContext): string | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const info = implementation.safeParse(envelope?.[CLIENT_INFO_META_KEY]);
  if (info.success) {
    return info.data.name;
  }
  // eslint-disable-next-line @typescript-eslint/no-deprecated, sonarjs/deprecation -- 2025-era clients send their name only in initialize, and this is where the SDK keeps it.
  return server.server.getClientVersion()?.name;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

export function paidError(ref: string): Error {
  return new Error(
    `${ref} is a paid listing that is not in your library. Buying is not available in the agent yet.`,
  );
}
