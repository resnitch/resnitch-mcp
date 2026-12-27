import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type InstallRecord,
  lockTimes,
  manifestPath,
  readManifest,
  updateManifest,
} from "../src/manifest.ts";
import { untrusted } from "../src/result.ts";
import { scanMeaning } from "../src/tools/installed.ts";
import { FakeApi, fail, libraryEntry, listMeta, ok, sha } from "./fake-api.ts";
import { connect, testToken } from "./harness.ts";

const execFileAsync = promisify(execFile);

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

const write = (
  dir: string,
  client: "codex" | "cursor" | "claude-code",
  installs: InstallRecord[],
) => updateManifest(dir, client, () => installs);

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
    files: { "SKILL.md": { sha256: sha("c"), size: 10 } },
    installed_at: "2026-12-05T00:00:00Z",
    ...overrides,
  };
}

describe("the manifest", () => {
  it("is empty before the first install, and round-trips with owner-only permissions", async () => {
    expect(await readManifest(home, "codex")).toEqual([]);
    await write(home, "codex", [record()]);
    expect(await readManifest(home, "codex")).toEqual([record()]);
    expect((await stat(manifestPath(home, "codex"))).mode & 0o777).toBe(0o600);
    expect(await readManifest(home, "cursor")).toEqual([]);
  });

  it("refuses a corrupt or foreign file instead of starting over", async () => {
    await write(home, "codex", []);
    const path = manifestPath(home, "codex");
    for (const body of ["{not json", JSON.stringify({ version: 2, installs: [] })]) {
      await writeFile(path, body);
      await expect(readManifest(home, "codex")).rejects.toThrow(
        `${path} is not a valid Resnitch manifest`,
      );
    }
  });

  it("changes the records as they are when the lock is taken", async () => {
    await write(home, "codex", [record()]);
    await updateManifest(home, "codex", (installs) => [...installs, record({ slug: "b" })]);
    expect((await readManifest(home, "codex")).map((r) => r.slug)).toEqual(["code-review", "b"]);
  });

  it("loses no record when two processes update it at once", async () => {
    const writer = fileURLToPath(new URL("manifest-writer.ts", import.meta.url));
    const run = (id: string) => execFileAsync(process.execPath, [writer, home, id, "25"]);
    await Promise.all([run("a"), run("b")]);
    const slugs = (await readManifest(home, "codex")).map((r) => r.slug);
    expect(slugs).toHaveLength(50);
    expect(new Set(slugs).size).toBe(50);
    expect(await readdir(join(home, ".resnitch", "manifests"))).toEqual(["codex.json"]);
  });

  it("always releases the lock, takes over a stale one, and gives up on a held one", async () => {
    const lockPath = `${manifestPath(home, "codex")}.lock`;
    await expect(
      updateManifest(home, "codex", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(stat(lockPath)).rejects.toThrow(/ENOENT/);

    // A holder whose lock was taken over leaves the new owner's lock alone.
    await updateManifest(home, "codex", (installs) => {
      writeFileSync(lockPath, "another holder");
      return installs;
    });
    expect(await readFile(lockPath, "utf8")).toBe("another holder");
    await rm(lockPath);

    await writeFile(lockPath, "");
    const old = new Date(Date.now() - lockTimes.staleMs - 1000);
    await utimes(lockPath, old, old);
    await write(home, "codex", [record()]);
    expect(await readManifest(home, "codex")).toHaveLength(1);

    await writeFile(lockPath, "");
    const wait = lockTimes.waitMs;
    lockTimes.waitMs = 50;
    try {
      await expect(write(home, "codex", [])).rejects.toThrow(
        "is held by another Resnitch MCP server",
      );
    } finally {
      lockTimes.waitMs = wait;
    }
    expect(await readManifest(home, "codex")).toHaveLength(1);
  });

  it("leaves no temporary file behind", async () => {
    await write(home, "codex", [record()]);
    await write(home, "codex", []);
    const dir = join(home, ".resnitch", "manifests");
    expect(await readFile(join(dir, "codex.json"), "utf8")).toContain('"installs": []');
    expect(await readdir(dir)).toEqual(["codex.json"]);
  });
});

describe("list_installed", () => {
  it("lists every client's installs, or one client's", async () => {
    await write(home, "claude-code", [record()]);
    await write(home, "codex", [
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
    await write(home, "cursor", []);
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
    await write(home, "claude-code", [
      record({ slug: "outdated" }),
      record({ slug: "current", entry_id: "e-current", version_id: "v-current" }),
      record({ slug: "pending", entry_id: "e-pending" }),
      record({ slug: "gone", entry_id: "e-gone" }),
      record({ slug: "older-api", entry_id: "e-older" }),
      record({ slug: "odd-scan", entry_id: "e-odd" }),
      record({ slug: "new-values", entry_id: "e-new" }),
    ]);
    const newer = libraryEntry().latest_version;
    const scan = { result: "clean", scanned_at: "2026-12-04T01:00:00Z" };
    // Exactly at the cap: shown whole, not marked as cut.
    const changelog = "Faster review".padEnd(1000, ".");
    const pages = [
      [
        libraryEntry({ latest_version: { ...newer, changelog, scan } }),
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
        // An API from before resnitch-api#272 sends neither field.
        libraryEntry({ id: "e-older" }),
        // A value this server cannot read is left out; null keeps the API's
        // meaning, and a result value a newer API adds is passed on.
        libraryEntry({
          id: "e-odd",
          latest_version: { ...newer, changelog: null, scan: { result: 1 } },
        }),
        libraryEntry({
          id: "e-new",
          latest_version: { ...newer, changelog: 5, scan: { ...scan, result: "new-value" } },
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
      notice: untrusted,
      updates: [
        {
          slug: "outdated",
          installed: "1.0.0",
          status: "update_available",
          latest: "1.1.0",
          latest_sha256: sha("b"),
          changelog,
          scan,
        },
        { slug: "current", status: "up_to_date" },
        { slug: "pending", status: "no_approved_version" },
        { slug: "gone", status: "not_in_library" },
        { slug: "older-api", status: "update_available", latest: "1.1.0" },
        { slug: "odd-scan", status: "update_available", changelog: null },
        { slug: "new-values", status: "update_available", scan: { ...scan, result: "new-value" } },
      ],
      note: expect.stringContaining(scanMeaning) as unknown,
    });
    const updates = (result.data as { updates: object[] }).updates;
    expect(updates[0]).not.toHaveProperty("changelog_truncated");
    expect(updates[4]).not.toHaveProperty("changelog");
    expect(updates[4]).not.toHaveProperty("scan");
    expect(updates[5]).not.toHaveProperty("scan");
    expect(updates[6]).not.toHaveProperty("changelog");
    expect(fake.requests.map((request) => new URL(request.url).search)).toEqual([
      "?limit=50&offset=0",
      "?limit=50&offset=50",
    ]);
    expect(fake.requests[0]?.headers.get("authorization")).toBe(`Bearer ${testToken}`);
  });

  it("needs a token, the library:read scope, and an API with the library", async () => {
    await write(home, "codex", [record()]);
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
