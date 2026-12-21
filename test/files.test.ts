import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  changedFiles,
  cleanWork,
  describeChanges,
  placeTree,
  refuseSymlinks,
  removeTree,
  replaceTree,
  sha256,
} from "../src/files.ts";

// Passes through, so the test can see the flags every write used.
vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

// root/skills/review is the install; work folders go in root, next to skills.
let root: string;
let skills: string;
let target: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "resnitch-files-")));
  skills = join(root, "skills");
  target = join(skills, "review");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const tree = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([name, text]) => [name, Buffer.from(text)]));
const file = (text: string) => ({ sha256: sha256(Buffer.from(text)), size: text.length });

describe("placeTree", () => {
  it("writes new files with plain permissions, outside the skills folder until done", async () => {
    vi.mocked(writeFile).mockClear();
    const written = await placeTree(target, tree({ "SKILL.md": "a", "scripts/run.sh": "bb" }));
    expect(written).toEqual({ "SKILL.md": file("a"), "scripts/run.sh": file("bb") });
    expect(await readFile(join(target, "scripts/run.sh"), "utf8")).toBe("bb");
    expect((await stat(join(target, "scripts/run.sh"))).mode & 0o777).toBe(0o644);
    expect((await stat(target)).mode & 0o777).toBe(0o755);
    expect(await readdir(root)).toEqual(["skills"]);
    expect(await readdir(skills)).toEqual(["review"]);
    // Every file is created new (wx): a name that already exists is never written through.
    const calls = vi.mocked(writeFile).mock.calls;
    expect(calls.map(([path]) => path)).toEqual([
      expect.stringMatching(/^.+\/\.resnitch-staging-[0-9a-f-]{36}\/\.resnitch-work$/) as unknown,
      expect.stringMatching(/\/tree\/SKILL\.md$/) as unknown,
      expect.stringMatching(/\/tree\/scripts\/run\.sh$/) as unknown,
    ]);
    expect(calls.map(([, , options]) => (options as { flag: string }).flag)).toEqual([
      "wx",
      "wx",
      "wx",
    ]);
  });

  it("never writes into a folder that exists, and cleans up", async () => {
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "mine.txt"), "user file");
    await expect(placeTree(target, tree({ "SKILL.md": "a" }))).rejects.toThrow();
    expect(await readdir(root)).toEqual(["skills"]);
    expect(await readdir(target)).toEqual(["mine.txt"]);
  });

  it("refuses a path that leaves the folder even if a caller skipped the zip checks", async () => {
    await expect(placeTree(target, tree({ "../escape": "a" }))).rejects.toThrow(
      'refusing to write outside the install folder: "../escape"',
    );
    expect(await readdir(root)).toEqual(["skills"]);
    expect(await readdir(skills)).toEqual([]);
  });
});

describe("changedFiles", () => {
  it("is empty for an untouched install, null for a missing one, and . for a symlink", async () => {
    const written = await placeTree(target, tree({ "SKILL.md": "a", "docs/x.md": "b" }));
    expect(await changedFiles(target, written)).toEqual([]);
    expect(await changedFiles(join(skills, "gone"), written)).toBeNull();
    await symlink(target, join(skills, "link"));
    expect(await changedFiles(join(skills, "link"), written)).toEqual(["."]);
  });

  it("lists changed, added, removed and symlinked files, and new folders", async () => {
    const written = await placeTree(
      target,
      tree({ "SKILL.md": "a", "docs/x.md": "b", "c.md": "c" }),
    );
    await writeFile(join(target, "SKILL.md"), "b");
    await writeFile(join(target, "docs/notes.md"), "mine");
    await rm(join(target, "c.md"));
    await mkdir(join(target, "empty"));
    await rm(join(target, "docs/x.md"));
    await symlink("/etc/hosts", join(target, "docs/x.md"));
    expect(await changedFiles(target, written)).toEqual([
      "SKILL.md",
      "c.md",
      "docs/notes.md",
      "docs/x.md",
      "empty",
    ]);
  });

  it("reports unknown files and files of another size without reading them", async () => {
    const written = await placeTree(target, tree({ "SKILL.md": "a" }));
    await writeFile(join(target, "SKILL.md"), "longer");
    await writeFile(join(target, "secret.key"), "x");
    await chmod(join(target, "SKILL.md"), 0);
    await chmod(join(target, "secret.key"), 0);
    expect(await changedFiles(target, written)).toEqual(["SKILL.md", "secret.key"]);
  });
});

describe("replaceTree and removeTree", () => {
  it("swap and remove the folder and leave nothing else behind", async () => {
    const v1 = await placeTree(target, tree({ "SKILL.md": "v1", "old.md": "x" }));
    const v2 = await replaceTree(target, tree({ "SKILL.md": "v2" }), v1);
    expect(await readdir(target)).toEqual(["SKILL.md"]);
    expect(await changedFiles(target, v2)).toEqual([]);
    expect(await readdir(root)).toEqual(["skills"]);
    await removeTree(target, v2);
    expect(await readdir(skills)).toEqual([]);
    expect(await readdir(root)).toEqual(["skills"]);
  });

  it("put the folder back when it changed after the caller checked it", async () => {
    const v1 = await placeTree(target, tree({ "SKILL.md": "v1" }));
    await writeFile(join(target, "SKILL.md"), "edited while the download ran");
    await expect(replaceTree(target, tree({ "SKILL.md": "v2" }), v1)).rejects.toThrow(
      `These files in ${target} changed since they were installed: "SKILL.md". Nothing was changed.`,
    );
    await expect(removeTree(target, v1)).rejects.toThrow("Nothing was changed");
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("edited while the download ran");
    expect(await readdir(root)).toEqual(["skills"]);
  });

  it("keeps the old folder when the new one cannot be put in place", async () => {
    const v1 = await placeTree(target, tree({ "SKILL.md": "v1" }));
    await chmod(skills, 0o555);
    try {
      await expect(replaceTree(target, tree({ "SKILL.md": "v2" }), v1)).rejects.toThrow();
    } finally {
      await chmod(skills, 0o755);
    }
    expect(await readFile(join(target, "SKILL.md"), "utf8")).toBe("v1");
    expect(await readdir(root)).toEqual(["skills"]);
  });
});

describe("cleanWork", () => {
  it("removes only work folders it made: by name and marker, never through a symlink", async () => {
    const make = async (name: string, marked: boolean) => {
      await mkdir(join(root, name, "tree"), { recursive: true });
      if (marked) {
        await writeFile(join(root, name, ".resnitch-work"), "");
      }
      return name;
    };
    const stale = await make(`.resnitch-staging-${randomUUID()}`, true);
    const unmarked = await make(`.resnitch-old-${randomUUID()}`, false);
    const lookalike = await make(".resnitch-staging-mine", true);
    const other = await make("notes", true);
    const linked = `.resnitch-old-${randomUUID()}`;
    await symlink(join(root, other), join(root, linked));
    expect(await cleanWork(root)).toEqual([join(root, stale)]);
    expect(new Set(await readdir(root))).toEqual(new Set([unmarked, lookalike, other, linked]));
    expect(await cleanWork(join(root, "missing"))).toEqual([]);
  });
});

describe("refuseSymlinks", () => {
  it("refuses a symlinked folder between base and path, but not missing ones", async () => {
    const project = join(root, "project");
    await mkdir(join(root, "real"));
    await mkdir(project);
    await symlink(join(root, "real"), join(project, "linked"));
    await expect(refuseSymlinks(project, join(project, "linked", "skills"))).rejects.toThrow(
      `${join(project, "linked")} is a symlink`,
    );
    await expect(
      refuseSymlinks(project, join(project, ".claude", "skills")),
    ).resolves.toBeUndefined();
    await expect(refuseSymlinks(project, join(root, "real"))).rejects.toThrow("is not inside");
  });
});

describe("describeChanges", () => {
  it("shows at most ten names, quoted and escaped", () => {
    const names = ["a\u202Eb", ...Array.from({ length: 11 }, (_, i) => `f${String(i)}`)];
    const text = describeChanges("/s/x", names);
    expect(text).toContain('"a\\u202eb", "f0"');
    expect(text).toContain('"f8" and 2 more.');
  });
});
