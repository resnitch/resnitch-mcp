import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

// Writing an install's files, and checking them later. The server only ever
// replaces or deletes a folder whose content is exactly what it wrote.

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Writes files into a new folder next to target, then renames it to target in
 * one step. Target must not exist. Returns each file's sha256.
 */
export async function placeTree(
  target: string,
  files: Map<string, Buffer>,
): Promise<Record<string, string>> {
  await mkdir(dirname(target), { recursive: true });
  const staging = await writeStaging(target, files);
  try {
    await rename(staging.path, target);
  } catch (error) {
    await rm(staging.path, { recursive: true, force: true });
    throw error;
  }
  return staging.hashes;
}

/** Swaps target, which must hold exactly what the server wrote, for files. */
export async function replaceTree(
  target: string,
  files: Map<string, Buffer>,
): Promise<Record<string, string>> {
  const staging = await writeStaging(target, files);
  const old = sibling(target, "old");
  try {
    await rename(target, old);
  } catch (error) {
    await rm(staging.path, { recursive: true, force: true });
    throw error;
  }
  try {
    await rename(staging.path, target);
  } catch (error) {
    await rename(old, target);
    await rm(staging.path, { recursive: true, force: true });
    throw error;
  }
  await rm(old, { recursive: true, force: true });
  return staging.hashes;
}

/** Deletes target, which must hold exactly what the server wrote. */
export async function removeTree(target: string): Promise<void> {
  const old = sibling(target, "old");
  await rename(target, old);
  await rm(old, { recursive: true, force: true });
}

async function writeStaging(target: string, files: Map<string, Buffer>) {
  const path = sibling(target, "staging");
  // A new, private folder: nothing else can have put a symlink in it.
  await mkdir(path, { mode: 0o700 });
  const hashes: Record<string, string> = {};
  try {
    for (const [name, data] of files) {
      const file = resolve(path, name);
      if (!file.startsWith(path + sep)) {
        throw new Error(`refusing to write outside the install folder: ${name}`);
      }
      await mkdir(dirname(file), { recursive: true, mode: 0o755 });
      await writeFile(file, data, { flag: "wx", mode: 0o644 });
      hashes[name] = sha256(data);
    }
    await chmod(path, 0o755);
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }
  return { path, hashes };
}

function sibling(target: string, kind: string): string {
  return join(dirname(target), `.resnitch-${kind}-${randomUUID()}`);
}

/**
 * Compares the folder with the files the server wrote there. Returns the paths
 * that were added, changed, removed, or are not regular files; empty when the
 * folder is exactly as written. A missing folder returns null.
 */
export async function changedFiles(
  target: string,
  written: Record<string, string>,
): Promise<string[] | null> {
  try {
    await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const expected = new Map(Object.entries(written));
  const folders = new Set(Object.keys(written).flatMap(parents));
  const changed: string[] = [];
  for (const entry of await readdir(target, { recursive: true, withFileTypes: true })) {
    const name = relative(target, join(entry.parentPath, entry.name)).split(sep).join("/");
    if (entry.isDirectory() && folders.has(name)) {
      continue;
    }
    const hash = expected.get(name);
    expected.delete(name);
    if (!entry.isFile() || hash !== sha256(await readFile(join(target, name)))) {
      changed.push(name);
    }
  }
  changed.push(...expected.keys());
  return changed.sort((a, b) => Number(a > b) - Number(a < b));
}

function parents(name: string): string[] {
  const parts = name.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}
