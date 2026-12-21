import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changedFiles, placeTree, removeTree, replaceTree, sha256 } from "../src/files.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "resnitch-files-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const tree = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([name, text]) => [name, Buffer.from(text)]));

describe("placeTree", () => {
  it("writes the files with plain permissions and returns their hashes", async () => {
    const target = join(root, "skills", "review");
    const hashes = await placeTree(target, tree({ "SKILL.md": "a", "scripts/run.sh": "b" }));
    expect(hashes).toEqual({
      "SKILL.md": sha256(Buffer.from("a")),
      "scripts/run.sh": sha256(Buffer.from("b")),
    });
    expect(await readFile(join(target, "scripts/run.sh"), "utf8")).toBe("b");
    expect((await stat(join(target, "scripts/run.sh"))).mode & 0o777).toBe(0o644);
    expect((await stat(target)).mode & 0o777).toBe(0o755);
    expect(await readdir(join(root, "skills"))).toEqual(["review"]);
  });

  it("never writes into a folder that exists, and cleans up", async () => {
    const target = join(root, "review");
    await mkdir(target);
    await writeFile(join(target, "mine.txt"), "user file");
    await expect(placeTree(target, tree({ "SKILL.md": "a" }))).rejects.toThrow();
    expect(await readdir(root)).toEqual(["review"]);
    expect(await readdir(target)).toEqual(["mine.txt"]);
  });

  it("refuses a path that leaves the folder even if a caller skipped the zip checks", async () => {
    await expect(placeTree(join(root, "x"), tree({ "../escape": "a" }))).rejects.toThrow(
      /outside the install folder/,
    );
    expect(await readdir(root)).toEqual([]);
  });
});

describe("changedFiles", () => {
  it("is empty for an untouched install and null for a missing folder", async () => {
    const target = join(root, "review");
    const hashes = await placeTree(target, tree({ "SKILL.md": "a", "docs/x.md": "b" }));
    expect(await changedFiles(target, hashes)).toEqual([]);
    expect(await changedFiles(join(root, "gone"), hashes)).toBeNull();
  });

  it("lists changed, added, removed and symlinked files, and new folders", async () => {
    const target = join(root, "review");
    const hashes = await placeTree(
      target,
      tree({ "SKILL.md": "a", "docs/x.md": "b", "c.md": "c" }),
    );
    await writeFile(join(target, "SKILL.md"), "edited");
    await writeFile(join(target, "docs/notes.md"), "mine");
    await rm(join(target, "c.md"));
    await mkdir(join(target, "empty"));
    await rm(join(target, "docs/x.md"));
    await symlink("/etc/hosts", join(target, "docs/x.md"));
    expect(await changedFiles(target, hashes)).toEqual([
      "SKILL.md",
      "c.md",
      "docs/notes.md",
      "docs/x.md",
      "empty",
    ]);
  });
});

describe("replaceTree and removeTree", () => {
  it("swap and remove the folder and leave nothing else behind", async () => {
    const target = join(root, "review");
    await placeTree(target, tree({ "SKILL.md": "v1", "old.md": "x" }));
    const hashes = await replaceTree(target, tree({ "SKILL.md": "v2" }));
    expect(await readdir(target)).toEqual(["SKILL.md"]);
    expect(await changedFiles(target, hashes)).toEqual([]);
    expect(await readdir(root)).toEqual(["review"]);
    await removeTree(target);
    expect(await readdir(root)).toEqual([]);
  });

  it("keeps the old folder when the new one cannot be written", async () => {
    const target = join(root, "review");
    await placeTree(target, tree({ "SKILL.md": "v1" }));
    await chmod(root, 0o555);
    try {
      await expect(replaceTree(target, tree({ "SKILL.md": "v2" }))).rejects.toThrow();
    } finally {
      await chmod(root, 0o755);
    }
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("v1");
    expect(await readdir(root)).toEqual(["review"]);
  });
});
