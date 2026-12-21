import { lstat } from "node:fs/promises";
import {
  CLIENT_INFO_META_KEY,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import type { Api, Download, LibraryEntry } from "./api.ts";
import type { Scope } from "./clients.ts";
import type { InstallRecord } from "./manifest.ts";
import { readZip } from "./zip.ts";

// The steps install and update share: download and check a version, and
// describe what was written.

export type Fetched = { files: Map<string, Buffer>; link: Download };

/** Downloads the entry's approved zip, checks it, and reads it in memory. */
export async function fetchVersion(api: Api, entry: LibraryEntry): Promise<Fetched> {
  const ref = `${entry.listing.seller.handle}/${entry.listing.slug}`;
  if (entry.install?.kind !== "artifact") {
    throw new Error(`${ref} has no approved version yet.`);
  }
  if (entry.listing.type !== "skill") {
    throw new Error(
      `Installing ${entry.listing.type} listings is not supported yet; only skills are.`,
    );
  }
  const link = await api.download(entry.id, entry.install.version_id);
  if (link.sha256 !== entry.install.sha256 || link.version_id !== entry.install.version_id) {
    throw new Error(`The API named two different zips for ${ref}; nothing was installed.`);
  }
  const files = readZip(await api.fetchArtifact(link.url, link.sha256));
  return { files, link };
}

export function installRecord(
  entry: LibraryEntry,
  fetched: Fetched,
  where: { scope: Scope; path: string },
  files: Record<string, string>,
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

export function modifiedError(path: string, changed: string[], verb: string): Error {
  return new Error(
    `These files in ${path} changed since they were installed: ${changed.join(", ")}. Nothing was ${verb}. Ask the user to restore or move them first.`,
  );
}
