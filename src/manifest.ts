import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
  /** Each written file, by its path relative to `path`, and its sha256. */
  files: z.record(z.string(), sha256Hex),
  installed_at: z.string(),
});
export type InstallRecord = z.infer<typeof installRecord>;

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

/** Replaces the manifest in one rename, so a crash never leaves half a file. */
// ponytail: two server processes writing the same manifest at once can lose an
// update (the last rename wins); add a lock file if agents ever run installs in parallel.
export async function writeManifest(home: string, client: ClientId, installs: InstallRecord[]) {
  const path = manifestPath(home, client);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  const body = `${JSON.stringify({ version: 1, installs }, null, 2)}\n`;
  await writeFile(temp, body, { mode: 0o600, flag: "wx" });
  await rename(temp, path);
}
