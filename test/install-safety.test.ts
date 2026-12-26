import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readManifest, updateManifest } from "../src/manifest.ts";
import { untrusted } from "../src/result.ts";
import { ok } from "./fake-api.ts";
import { connect, testToken } from "./harness.ts";
import { Market, skillZip } from "./market.ts";

// The install tools against races, symlinks, other installs, and bad API data.

let home: string;
let market: Market;
let session: Awaited<ReturnType<typeof connect>> | undefined;
const skills = () => join(home, ".claude", "skills");
const ref = { handle: "alice", slug: "code-review" };

// Passes through, so a test can act between two reads the server makes.
vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFile: vi.fn(actual.readFile) as typeof actual.readFile };
});

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "resnitch-safety-")));
  market = new Market();
  market.add({ slug: "code-review" }, [{ semver: "1.0.0", zip: skillZip("review", "v1") }]);
});
afterEach(async () => {
  await session?.close();
  session = undefined;
  await rm(home, { recursive: true, force: true });
});

async function open(clientName = "claude-code") {
  session = await connect(market.api, { home, cwd: home, token: testToken, clientName });
  return session;
}

describe("update while the download runs", () => {
  it("keeps an edit made after the first check, and changes nothing", async () => {
    await (await open()).call("install", ref);
    market.release("alice/code-review", "1.1.0", skillZip("review", "v2"));
    market.onDownload = () => writeFile(join(skills(), "review", "SKILL.md"), "edited meanwhile");
    const result = await session?.call("update", ref);
    expect(result?.text).toContain(
      'changed since they were installed: "SKILL.md". Nothing was changed.',
    );
    expect(await readFile(join(skills(), "review", "SKILL.md"), "utf8")).toBe("edited meanwhile");
    expect((await readManifest(home, "claude-code"))[0]?.semver).toBe("1.0.0");
    expect(await readdir(join(home, ".claude"))).toEqual(["skills"]);
  });

  it("keeps a record another process wrote meanwhile, and updates its own by path", async () => {
    await (await open()).call("install", ref);
    market.release("alice/code-review", "1.1.0", skillZip("review", "v2"));
    market.onDownload = async () => {
      const [mine] = await readManifest(home, "claude-code");
      if (mine !== undefined) {
        await updateManifest(home, "claude-code", (records) => [
          ...records,
          { ...mine, slug: "other", path: join(skills(), "other") },
        ]);
      }
    };
    expect((await session?.call("update", ref))?.isError).toBe(false);
    const records = await readManifest(home, "claude-code");
    expect(records.map((r) => [r.slug, r.semver])).toEqual([
      ["code-review", "1.1.0"],
      ["other", "1.0.0"],
    ]);
  });
});

describe("symlinks", () => {
  it("refuses a project install through a symlinked folder", async () => {
    const project = join(home, "project");
    await mkdir(join(home, "elsewhere"), { recursive: true });
    await mkdir(project);
    await symlink(join(home, "elsewhere"), join(project, ".claude"));
    const result = await (await open()).call("install", {
      ...ref,
      scope: "project",
      project_dir: project,
    });
    expect(result.text).toContain(`${join(project, ".claude")} is a symlink`);
    expect(await readdir(join(home, "elsewhere"))).toEqual([]);
  });

  it("checks the project path again right before writing", async () => {
    const project = join(home, "project");
    await mkdir(join(home, "elsewhere"), { recursive: true });
    await mkdir(project);
    // The download takes a while; meanwhile .claude turns into a symlink.
    market.onDownload = () => symlink(join(home, "elsewhere"), join(project, ".claude"));
    const result = await (await open()).call("install", {
      ...ref,
      scope: "project",
      project_dir: project,
    });
    expect(result.text).toContain(`${join(project, ".claude")} is a symlink`);
    expect(await readdir(join(home, "elsewhere"))).toEqual([]);
  });

  // Moves the project's .claude away and leaves a symlink to it in its place.
  const linkAway = async (project: string) => {
    await rename(join(project, ".claude"), join(project, "moved"));
    await symlink(join(project, "moved"), join(project, ".claude"));
  };
  const installInProject = async () => {
    const project = join(home, "project");
    await mkdir(project);
    const at = { ...ref, scope: "project", project_dir: project };
    await (await open()).call("install", at);
    const skill = await readFile(join(project, ".claude", "skills", "review", "SKILL.md"), "utf8");
    return { project, at, skill };
  };

  it("checks the project path again right before an update writes", async () => {
    const { project, at, skill } = await installInProject();
    market.release("alice/code-review", "1.1.0", skillZip("review", "v2"));
    market.onDownload = () => linkAway(project);
    const result = await session?.call("update", at);
    expect(result?.text).toContain(`${join(project, ".claude")} is a symlink`);
    const moved = join(project, "moved", "skills", "review", "SKILL.md");
    expect(await readFile(moved, "utf8")).toBe(skill);
  });

  it("checks the project path again right before an uninstall removes", async () => {
    const { project, at, skill } = await installInProject();
    const { readFile: read } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    // The next read (the manifest) comes after the first check.
    vi.mocked(readFile).mockImplementationOnce(async (...args: Parameters<typeof read>) => {
      await linkAway(project);
      return read(...args);
    });
    const result = await session?.call("uninstall", at);
    expect(result?.text).toContain(`${join(project, ".claude")} is a symlink`);
    const moved = join(project, "moved", "skills", "review", "SKILL.md");
    expect(await readFile(moved, "utf8")).toBe(skill);
  });

  it("follows a symlinked user skills folder and reports where the files went", async () => {
    await mkdir(join(home, "dotfiles", "skills"), { recursive: true });
    await mkdir(join(home, ".claude"));
    await symlink(join(home, "dotfiles", "skills"), skills());
    const result = await (await open()).call("install", ref);
    expect(result.data).toMatchObject({
      installed: {
        path: join(skills(), "review"),
        real_path: join(home, "dotfiles", "skills", "review"),
      },
    });
    expect(await readdir(join(home, "dotfiles"))).toEqual(["skills"]);
  });
});

describe("other installs", () => {
  it("never takes a folder another client's install owns", async () => {
    const project = join(home, "project");
    await mkdir(project);
    const at = { ...ref, scope: "project", project_dir: project };
    await (await open()).call("install", { ...at, client: "codex" });
    const result = await session?.call("install", { ...at, client: "antigravity" });
    expect(result?.text).toContain(
      `${join(project, ".agents/skills/review")} holds alice/code-review, installed for codex.`,
    );
  });

  it("finds an install only in the folder it was made in", async () => {
    const project = join(home, "project");
    await mkdir(project);
    await (await open()).call("install", ref);
    const result = await session?.call("uninstall", {
      ...ref,
      scope: "project",
      project_dir: project,
    });
    expect(result?.text).toContain(
      `is not installed for claude-code in ${join(project, ".claude/skills")}`,
    );
    expect(await readdir(skills())).toEqual(["review"]);
  });
});

describe("dry runs", () => {
  it("refuse to plan an uninstall of a folder with the user's changes", async () => {
    await (await open()).call("install", ref);
    await writeFile(join(skills(), "review", "notes.md"), "mine");
    const result = await session?.call("uninstall", { ...ref, dry_run: true });
    expect(result).toMatchObject({ isError: true });
    expect(result?.text).toContain('changed since they were installed: "notes.md"');
    expect(new Set(await readdir(join(skills(), "review")))).toEqual(
      new Set(["SKILL.md", "notes.md"]),
    );
  });

  it("show an update of a folder with the user's changes, with the whole changelog", async () => {
    await (await open()).call("install", ref);
    await writeFile(join(skills(), "review", "SKILL.md"), "my edits");
    const changelog = "y".repeat(1434);
    market.release("alice/code-review", "1.1.0", skillZip("review", "v2"), { changelog });
    const refusal = 'changed since they were installed: "SKILL.md". Nothing was changed.';
    // refused first, then the changelog the user reads before moving their edits.
    const downloads = market.api.requests.length;
    const plan = await session?.call("update", { ...ref, dry_run: true });
    expect(plan).toMatchObject({ isError: false, data: { notice: untrusted } });
    expect(plan?.data).toMatchObject({
      would_update: { to: "1.1.0", changelog },
      refused: expect.stringContaining(refusal) as unknown,
      note: expect.stringContaining(
        "update refuses until the folder is restored to what was installed",
      ) as unknown,
    });
    expect(Object.keys(plan?.data ?? {}).slice(0, 2)).toEqual(["dry_run", "refused"]);
    expect((await session?.call("update", ref))?.text).toContain(refusal);
    const urls = market.api.requests.slice(downloads).map((r) => r.url);
    expect(urls.filter((url) => /download|artifacts/.test(url))).toEqual([]);
    expect(await readFile(join(skills(), "review", "SKILL.md"), "utf8")).toBe("my edits");
  });
});

describe("failures", () => {
  it("removes the new folder again when the manifest cannot be written", async () => {
    const manifests = join(home, ".resnitch", "manifests");
    await mkdir(manifests, { recursive: true });
    await chmod(manifests, 0o555);
    try {
      expect((await (await open()).call("install", ref)).text).toContain("EACCES");
    } finally {
      await chmod(manifests, 0o755);
    }
    expect(await readdir(skills())).toEqual([]);
  });

  it("refuses a download whose sha256 differs from the library entry", async () => {
    market.library.push("alice/code-review");
    const version = market.items.get("alice/code-review")?.versions[0]?.id ?? "";
    market.api.on("GET", /\/download$/, () =>
      ok({
        url: "https://downloads.invalid/a.zip",
        sha256: "f".repeat(64),
        semver: "1.0.0",
        version_id: version,
      }),
    );
    const result = await (await open()).call("install", ref);
    expect(result.text).toContain("The API named two different zips for alice/code-review");
    expect(market.api.requests.some((r) => r.url.includes("downloads.invalid"))).toBe(false);
  });

  it("refuses curated install facts that do not hold", async () => {
    const curated = { origin: "curated", seller: { handle: "resnitch", display_name: "Resnitch" } };
    const hints = {
      kind: "skill",
      repo: "a/b",
      ref: "main",
      tree_sha: "1".repeat(40),
      path: "s",
      skill_paths: ["s"],
    };
    market.add({ slug: "good", ...curated }, [], {
      kind: "upstream",
      source_url: "https://github.com/a/b",
      hints,
    });
    for (const [slug, bad] of [
      ["sha", { ...hints, tree_sha: "main" }],
      ["repo", { ...hints, repo: "a/b/../../c" }],
      ["path", { ...hints, path: "../../.ssh" }],
    ] as const) {
      market.add({ slug, ...curated }, [], {
        kind: "upstream",
        source_url: "https://github.com/a/b",
        hints: bad,
      });
    }
    await open();
    expect(
      (await session?.call("install", { handle: "resnitch", slug: "good" }))?.data,
    ).toMatchObject({ hints });
    for (const slug of ["sha", "repo", "path"]) {
      expect((await session?.call("install", { handle: "resnitch", slug }))?.text).toContain(
        `The install facts of resnitch/${slug} are not valid`,
      );
    }
  });
});
