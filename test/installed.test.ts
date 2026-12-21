import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstallRecord, manifestPath, readManifest, writeManifest } from "../src/manifest.ts";
import { FakeApi, fail, libraryEntry, listMeta, ok, sha } from "./fake-api.ts";
import { connect, testToken } from "./harness.ts";

let home: string;
let session: Awaited<ReturnType<typeof connect>> | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "resnitch-home-"));
});
afterEach(async () => {
  await session?.close();
  session = undefined;
  await rm(home, { recursive: true, force: true });
});

function record(overrides: Partial<InstallRecord> = {}): InstallRecord {
  return {
    handle: "alice",
    slug: "code-review",
    type: "skill",
    listing_id: "0193f1a0-0000-7000-8000-000000000001",
    entry_id: "0193f1a0-0000-7000-8000-0000000000e1",
    version_id: "0193f1a0-0000-7000-8000-0000000000v1",
    semver: "1.0.0",
    sha256: sha("a"),
    scope: "user",
    path: "/home/u/.claude/skills/code-review",
    files: { "SKILL.md": sha("c") },
    installed_at: "2026-12-05T00:00:00Z",
    ...overrides,
  };
}

describe("the manifest", () => {
  it("is empty before the first install, and round-trips with owner-only permissions", async () => {
    expect(await readManifest(home, "codex")).toEqual([]);
    await writeManifest(home, "codex", [record()]);
    expect(await readManifest(home, "codex")).toEqual([record()]);
    expect((await stat(manifestPath(home, "codex"))).mode & 0o777).toBe(0o600);
    expect(await readManifest(home, "cursor")).toEqual([]);
  });

  it("refuses a corrupt or foreign file instead of starting over", async () => {
    await writeManifest(home, "codex", []);
    const path = manifestPath(home, "codex");
    for (const body of ["{not json", JSON.stringify({ version: 2, installs: [] })]) {
      await writeFile(path, body);
      await expect(readManifest(home, "codex")).rejects.toThrow(
        `${path} is not a valid Resnitch manifest`,
      );
    }
  });

  it("leaves no temporary file behind", async () => {
    await writeManifest(home, "codex", [record()]);
    await writeManifest(home, "codex", []);
    const dir = join(home, ".resnitch", "manifests");
    expect(await readFile(join(dir, "codex.json"), "utf8")).toContain('"installs": []');
    expect(await readdir(dir)).toEqual(["codex.json"]);
  });
});

describe("list_installed", () => {
  it("lists every client's installs, or one client's", async () => {
    await writeManifest(home, "claude-code", [record()]);
    await writeManifest(home, "codex", [
      record({ slug: "lint", scope: "project", path: "/p/.agents/skills/lint" }),
    ]);
    session = await connect(new FakeApi(), { home });
    const all = await session.call("list_installed");
    expect(all.data).toEqual({
      installs: [
        expect.objectContaining({
          client: "claude-code",
          slug: "code-review",
          files: 1,
        }) as unknown,
        expect.objectContaining({ client: "codex", slug: "lint", scope: "project" }) as unknown,
      ],
    });
    const codex = await session.call("list_installed", { client: "codex" });
    expect((codex.data as { installs: unknown[] }).installs).toHaveLength(1);
  });

  it("reports a corrupt manifest", async () => {
    await writeManifest(home, "cursor", []);
    await writeFile(manifestPath(home, "cursor"), "garbage");
    session = await connect(new FakeApi(), { home });
    const result = await session.call("list_installed");
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("cursor.json is not a valid Resnitch manifest");
  });
});

describe("check_updates", () => {
  it("answers without the API when nothing is installed", async () => {
    const fake = new FakeApi();
    session = await connect(fake, { home });
    expect((await session.call("check_updates")).data).toMatchObject({ updates: [] });
    expect(fake.requests).toHaveLength(0);
  });

  it("compares each install with the newest approved version, across library pages", async () => {
    await writeManifest(home, "claude-code", [
      record({ slug: "outdated" }),
      record({ slug: "current", entry_id: "e-current", version_id: "v-current" }),
      record({ slug: "pending", entry_id: "e-pending" }),
      record({ slug: "gone", entry_id: "e-gone" }),
    ]);
    const pages = [
      [
        libraryEntry(),
        libraryEntry({
          id: "e-current",
          latest_version: {
            id: "v-current",
            semver: "1.0.0",
            sha256: sha("a"),
            created_at: "2026-12-01T00:00:00Z",
          },
        }),
      ],
      // Taken down: the API shows only what identifies the listing.
      [
        libraryEntry({
          id: "e-pending",
          listing: {
            id: "l1",
            type: "skill",
            slug: "pending",
            origin: "seller",
            seller: { handle: "alice" },
          },
          latest_version: null,
          install: null,
        }),
      ],
    ];
    const fake = new FakeApi().on("GET", /^\/api\/v1\/library$/, (request) => {
      const offset = Number(new URL(request.url).searchParams.get("offset"));
      return ok(pages[offset / 50] ?? [], listMeta(51, 50, offset));
    });
    session = await connect(fake, { home, token: testToken });
    const result = await session.call("check_updates", { client: "claude-code" });
    expect(result.data).toMatchObject({
      updates: [
        {
          slug: "outdated",
          installed: "1.0.0",
          status: "update_available",
          latest: "1.1.0",
          latest_sha256: sha("b"),
        },
        { slug: "current", status: "up_to_date" },
        { slug: "pending", status: "no_approved_version" },
        { slug: "gone", status: "not_in_library" },
      ],
    });
    expect(fake.requests.map((request) => new URL(request.url).search)).toEqual([
      "?limit=50&offset=0",
      "?limit=50&offset=50",
    ]);
    expect(fake.requests[0]?.headers.get("authorization")).toBe(`Bearer ${testToken}`);
  });

  it("needs a token, the library:read scope, and an API with the library", async () => {
    await writeManifest(home, "codex", [record()]);
    session = await connect(new FakeApi(), { home });
    expect((await session.call("check_updates")).text).toContain("set RESNITCH_TOKEN");
    await session.close();

    session = await connect(new FakeApi(), { home, token: testToken });
    expect((await session.call("check_updates")).text).toBe(
      "https://api.test does not offer the library yet (resnitch-api#59), so this tool is not available there.",
    );
    await session.close();

    const scoped = new FakeApi().on("GET", /^\/api\/v1\/library$/, () =>
      fail(403, "Token is missing the library:read scope"),
    );
    session = await connect(scoped, { home, token: testToken });
    expect(await session.call("check_updates")).toMatchObject({
      isError: true,
      text: "Token is missing the library:read scope",
    });
  });
});
