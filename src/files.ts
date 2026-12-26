import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as z from "zod";
import type { WrittenFiles } from "./manifest.ts";
import { quoteName } from "./result.ts";

// Writing an install's files, and checking them later. The server only ever
// replaces or deletes a folder whose content is exactly what it wrote.
//
// Work folders (.resnitch-staging-<uuid>, .resnitch-old-<uuid>) go next to the
// skills folder, not in it, so an agent never loads a half-written or old skill
// from them. Each holds a marker file and the folder itself under tree/.

const marker = ".resnitch-work";
const workName = /^\.resnitch-(?:staging|old)-[0-9a-f-]{36}$/;

// Written into each marker, so the start-up clean-up of another server leaves
// this one's work folders alone while it runs.
const owner = JSON.stringify({
  pid: process.pid,
  started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
});
const markerPid = z.object({ pid: z.number().int().positive() });
const leftoverAfterMs = 60 * 60 * 1000;

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Writes files to a work folder, then renames it to target in one step. Target must not exist. */
export async function placeTree(target: string, files: Map<string, Buffer>): Promise<WrittenFiles> {
  const staging = await stage(target, files);
  try {
    await rename(join(staging.work, "tree"), target);
    return staging.written;
  } finally {
    await rm(staging.work, { recursive: true, force: true });
  }
}

/**
 * Swaps target for files. Target must still hold exactly `written` once it is
 * moved aside; otherwise it is put back and nothing changes.
 */
export async function replaceTree(
  target: string,
  files: Map<string, Buffer>,
  written: WrittenFiles,
): Promise<WrittenFiles> {
  const staging = await stage(target, files);
  try {
    const old = await takeAside(target, written);
    try {
      await rename(join(staging.work, "tree"), target);
    } catch (error) {
      await putBack(old, target);
      throw error;
    }
    await rm(old, { recursive: true, force: true });
    return staging.written;
  } finally {
    await rm(staging.work, { recursive: true, force: true });
  }
}

/** Deletes target, if it still holds exactly `written` once it is moved aside. */
export async function removeTree(target: string, written: WrittenFiles): Promise<void> {
  await rm(await takeAside(target, written), { recursive: true, force: true });
}

// Moving the folder first and checking it after means an edit made while a
// download ran is found, and nothing the user wrote is deleted.
async function takeAside(target: string, written: WrittenFiles): Promise<string> {
  const old = await newWork(target, "old");
  try {
    await rename(target, join(old, "tree"));
  } catch (error) {
    await rm(old, { recursive: true, force: true });
    throw error;
  }
  let changed: string[];
  try {
    // A folder that vanished meanwhile counts as changed, never as unchanged.
    changed = (await changedFiles(join(old, "tree"), written)) ?? ["."];
  } catch (error) {
    await putBack(old, target);
    throw error;
  }
  if (changed.length > 0) {
    await putBack(old, target);
    throw new Error(describeChanges(target, changed));
  }
  return old;
}

async function putBack(old: string, target: string): Promise<void> {
  try {
    await rename(join(old, "tree"), target);
  } catch (error) {
    // Without the marker, the start-up clean-up leaves these files alone.
    await rm(join(old, marker), { force: true });
    throw new Error(
      `${target} could not be put back; its files are in ${join(old, "tree")}: ${(error as Error).message}`,
    );
  }
  await rm(old, { recursive: true, force: true });
}

async function stage(target: string, files: Map<string, Buffer>) {
  const work = await newWork(target, "staging");
  const tree = join(work, "tree");
  const written: WrittenFiles = {};
  try {
    // A new, private folder: nothing else can have put a symlink in it.
    await mkdir(tree, { mode: 0o700 });
    for (const [name, data] of files) {
      const file = resolve(tree, name);
      if (!file.startsWith(tree + sep)) {
        throw new Error(`refusing to write outside the install folder: ${quoteName(name)}`);
      }
      await mkdir(dirname(file), { recursive: true, mode: 0o755 });
      await writeFile(file, data, { flag: "wx", mode: 0o644 });
      written[name] = { sha256: sha256(data), size: data.length };
    }
    await chmod(tree, 0o755);
  } catch (error) {
    await rm(work, { recursive: true, force: true });
    throw error;
  }
  return { work, written };
}

// Next to the skills folder, through its real path, so renames stay on one filesystem.
async function newWork(target: string, kind: "staging" | "old"): Promise<string> {
  await mkdir(dirname(target), { recursive: true });
  const work = join(dirname(await realpath(dirname(target))), `.resnitch-${kind}-${randomUUID()}`);
  await mkdir(work, { mode: 0o700 });
  await writeFile(join(work, marker), owner, { flag: "wx", mode: 0o600 });
  return work;
}

/**
 * Deletes work folders a crashed server left in dir: only its own (by name and
 * marker), at least an hour old, and only when the process that made them is
 * gone. A reused pid keeps a folder, which errs on the safe side.
 */
export async function cleanWork(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => []);
  const removed: string[] = [];
  for (const name of names.filter((n) => workName.test(n))) {
    const work = join(dir, name);
    const [folder, file] = await Promise.all([
      lstat(work),
      lstat(join(work, marker)).catch(() => null),
    ]);
    if (
      !folder.isDirectory() ||
      file?.isFile() !== true ||
      Date.now() - file.mtimeMs < leftoverAfterMs
    ) {
      continue;
    }
    const content = await readFile(join(work, marker), "utf8").catch(() => "");
    const made = markerPid.safeParse(parseJson(content));
    if (made.success && isAlive(made.data.pid)) {
      continue;
    }
    await rm(work, { recursive: true, force: true });
    removed.push(work);
  }
  return removed;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only checks that the process exists
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Refuses when a folder below base, down to path, exists as a symlink. */
export async function refuseSymlinks(base: string, path: string): Promise<void> {
  const rel = relative(base, path);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`${path} is not inside ${base}`);
  }
  let at = base;
  for (const part of rel.split(sep).filter(Boolean)) {
    at = join(at, part);
    const info = await lstatOrNull(at);
    if (info === null) {
      return;
    }
    if (info.isSymbolicLink()) {
      throw new Error(
        `${at} is a symlink. Project installs do not follow symlinks; nothing was changed.`,
      );
    }
  }
}

/**
 * Compares the folder with the files the server wrote there. Returns the paths
 * that were added, changed, removed, or are not regular files; empty when the
 * folder is exactly as written. A missing folder returns null. Files the server
 * did not write are listed without being read.
 */
export async function changedFiles(
  target: string,
  written: WrittenFiles,
): Promise<string[] | null> {
  const info = await lstatOrNull(target);
  if (info === null) {
    return null;
  }
  if (!info.isDirectory()) {
    return ["."];
  }
  const expected = new Map(Object.entries(written));
  const folders = new Set(Object.keys(written).flatMap(parents));
  const changed: string[] = [];
  for (const entry of await readdir(target, { recursive: true, withFileTypes: true })) {
    const name = relative(target, join(entry.parentPath, entry.name)).split(sep).join("/");
    if (entry.isDirectory() && folders.has(name)) {
      continue;
    }
    const want = expected.get(name);
    expected.delete(name);
    if (want === undefined || !entry.isFile() || !(await same(join(target, name), want))) {
      changed.push(name);
    }
  }
  changed.push(...expected.keys());
  return changed.sort((a, b) => Number(a > b) - Number(a < b));
}

async function same(file: string, want: WrittenFiles[string]): Promise<boolean> {
  return (await lstat(file)).size === want.size && sha256(await readFile(file)) === want.sha256;
}

/** The error text for a folder with changes, with the names marked as data. */
export function describeChanges(path: string, changed: string[]): string {
  const shown = changed.slice(0, 10).map(quoteName).join(", ");
  const more = changed.length > 10 ? ` and ${String(changed.length - 10)} more` : "";
  return `These files in ${path} changed since they were installed: ${shown}${more}. Nothing was changed. Ask the user to restore the folder to what was installed, or to move the whole folder away, first.`;
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function parents(name: string): string[] {
  const parts = name.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}
