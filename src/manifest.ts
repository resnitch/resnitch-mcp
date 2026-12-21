import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as z from "zod";
import { sha256Hex } from "./api.ts";
import type { ClientId } from "./clients.ts";

// One manifest per client, in ~/.resnitch/manifests/<client>.json: what the
// server installed, where, at which version, and the sha256 of every file it
// wrote, so it never touches a file it did not write.

export const installRecord = z.object({
  handle: z.string(),
  slug: z.string(),
  type: z.string(),
  listing_id: z.string(),
  entry_id: z.string(),
  version_id: z.string(),
  semver: z.string(),
  /** sha256 of the downloaded zip. */
  sha256: sha256Hex,
  scope: z.enum(["user", "project"]),
  /** The folder the files were written to, absolute. */
  path: z.string(),
  /** Each written file, by its path relative to `path`, with its sha256 and size. */
  files: z.record(
    z.string(),
    z.object({ sha256: sha256Hex, size: z.number().int().nonnegative() }),
  ),
  installed_at: z.string(),
});
export type InstallRecord = z.infer<typeof installRecord>;
export type WrittenFiles = InstallRecord["files"];

const manifestFile = z.object({ version: z.literal(1), installs: z.array(installRecord) });

export function manifestPath(home: string, client: ClientId): string {
  return join(home, ".resnitch", "manifests", `${client}.json`);
}

/** The client's install records; none when the manifest does not exist yet. */
export async function readManifest(home: string, client: ClientId): Promise<InstallRecord[]> {
  const path = manifestPath(home, client);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const result = manifestFile.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${path} is not a valid Resnitch manifest. Fix or move it; nothing was changed.`,
    );
  }
  return result.data.installs;
}

/**
 * Changes the client's records under an exclusive lock: `change` gets the
 * records as they are now and returns the new list, which replaces the
 * manifest in one rename. Two server processes never lose each other's records.
 */
export async function updateManifest(
  home: string,
  client: ClientId,
  change: (installs: InstallRecord[]) => InstallRecord[],
): Promise<void> {
  const path = manifestPath(home, client);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const owner = await lock(lockPath);
  try {
    const installs = change(await readManifest(home, client));
    const temp = `${path}.${randomUUID()}.tmp`;
    const body = `${JSON.stringify({ version: 1, installs }, null, 2)}\n`;
    await writeFile(temp, body, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    // Only our own lock: after a takeover the file belongs to another process.
    if ((await readFile(lockPath, "utf8").catch(() => "")) === owner) {
      await rm(lockPath, { force: true });
    }
  }
}

// A holder keeps the lock for one read and one write; a lock this old was left
// by a process that died holding it.
export const lockTimes = { staleMs: 10_000, waitMs: 15_000 };

/** Takes the lock file; returns the token written in it, which names this holder. */
async function lock(path: string): Promise<string> {
  const owner = `${String(process.pid)} ${randomUUID()}`;
  const deadline = Date.now() + lockTimes.waitMs;
  for (let delay = 5; ; delay = Math.min(delay * 2, 200)) {
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(owner);
      } finally {
        await handle.close();
      }
      return owner;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    const since = await stat(path).then(
      (s) => Date.now() - s.mtimeMs,
      () => 0,
    );
    if (since > lockTimes.staleMs) {
      // ponytail: two waiters that both find the same stale lock can race here
      // (one may remove the lock the other just took); needs a dead holder plus
      // two installs within the same few milliseconds.
      await rm(path, { force: true });
    } else if (Date.now() > deadline) {
      throw new Error(
        `${path} is held by another Resnitch MCP server. Try again; if no server is running, delete that file.`,
      );
    } else {
      await sleep(delay);
    }
  }
}
