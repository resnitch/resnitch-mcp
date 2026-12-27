import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { listing, listMeta, ok } from "./fake-api.ts";
import { testToken } from "./harness.ts";
import { Market, skillZip } from "./market.ts";

// Starts the built bin (pnpm test builds it first) the way a client does, with
// the fake marketplace served over HTTP.
const bin = fileURLToPath(new URL("../dist/index.mjs", import.meta.url));

const market = new Market();
market.api.on("GET", /^\/api\/v1\/listings$/, () => ok([listing()], listMeta(1, 20, 0)));
market.add({ slug: "code-review" }, [{ semver: "1.0.0", zip: skillZip("review", "v1") }]);

const leftover = `.resnitch-staging-${randomUUID()}`;
const foreign = `.resnitch-old-${randomUUID()}`;

let api: Awaited<ReturnType<Market["api"]["listen"]>>;
let client: Client;
// The server's home folder: manifests and user-scope installs go under it.
let home: string;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "resnitch-e2e-"));
  // What a crashed server leaves: a marked work folder two hours old, whose
  // process is gone; and a folder with a lookalike name it did not make.
  const marker = join(home, ".claude", leftover, ".resnitch-work");
  await mkdir(join(home, ".claude", leftover, "tree"), { recursive: true });
  await writeFile(marker, JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid }));
  const hoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(marker, hoursAgo, hoursAgo);
  await writeFile(join(home, ".claude", leftover, "tree", "SKILL.md"), "half written");
  await mkdir(join(home, ".claude", foreign));
  api = await market.api.listen();
  // Named like Claude Code, so the server picks Claude Code's skills folder.
  client = new Client({ name: "claude-code", version: "2.9.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      env: {
        ...getDefaultEnvironment(),
        HOME: home,
        RESNITCH_API_URL: api.url,
        RESNITCH_TOKEN: testToken,
      },
      cwd: home,
    }),
  );
});

afterAll(async () => {
  await client.close();
  await api.close();
  await rm(home, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const block = result.content[0];
  const text = block?.type === "text" ? block.text : "";
  expect(result.isError, text).not.toBe(true);
  return JSON.parse(text) as unknown;
}

describe("the bin over stdio", () => {
  it("removed the work folder a crashed server left, and only that one", async () => {
    expect(await readdir(join(home, ".claude"))).toEqual([foreign]);
  });

  it("identifies itself and lists its tools", async () => {
    expect(client.getServerVersion()).toMatchObject({ name: "resnitch", version: pkg.version });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "search_listings",
      "get_listing",
      "list_installed",
      "check_updates",
      "install",
      "update",
      "uninstall",
      "my_library",
      "claim",
    ]);
  });

  it("searches and reads the catalog through the API", async () => {
    expect(await call("search_listings", { q: "review" })).toMatchObject({
      results: [{ slug: "code-review" }],
    });
    expect(await call("get_listing", { handle: "alice", slug: "code-review" })).toMatchObject({
      listing: { slug: "code-review" },
    });
  });

  it("installs, updates and uninstalls a free skill, verified by hash", async () => {
    const ref = { handle: "alice", slug: "code-review" };
    const path = join(home, ".claude", "skills", "review");
    const skill = () => readFile(join(path, "SKILL.md"));
    const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

    expect(await call("install", ref)).toMatchObject({
      claimed: true,
      installed: { path, semver: "1.0.0" },
    });
    expect((await skill()).toString()).toContain("v1");
    expect(await call("list_installed")).toMatchObject({
      installs: [{ client: "claude-code", slug: "code-review", semver: "1.0.0" }],
    });

    const v2 = skillZip("review", "v2");
    const scan = { result: "clean", scanned_at: "2026-12-06T00:00:00Z" };
    market.release("alice/code-review", "1.1.0", v2, { changelog: "Adds v2.", scan });
    expect(await call("check_updates")).toMatchObject({
      updates: [
        {
          status: "update_available",
          latest: "1.1.0",
          latest_sha256: sha(v2),
          changelog: "Adds v2.",
          scan,
        },
      ],
    });
    expect(await call("update", ref)).toMatchObject({
      updated: { from: "1.0.0", to: "1.1.0", sha256: sha(v2) },
    });
    expect((await skill()).toString()).toContain("v2");
    expect(await call("check_updates")).toMatchObject({ updates: [{ status: "up_to_date" }] });

    expect(await call("my_library")).toMatchObject({
      results: [{ slug: "code-review", latest: "1.1.0" }],
    });
    expect(await call("claim", ref)).toMatchObject({ entry: { slug: "code-review" } });
    expect(await call("uninstall", ref)).toEqual({ removed: path });
    await expect(skill()).rejects.toThrow(/ENOENT/);
    expect(await call("list_installed")).toEqual({ installs: [] });
  });
});

describe("the bin with a bad configuration", () => {
  it("exits with a message on stderr and nothing on stdout", () => {
    const run = spawnSync(process.execPath, [bin], {
      env: { ...getDefaultEnvironment(), RESNITCH_API_URL: "http://api.example" },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("RESNITCH_API_URL must be an https:// origin");
  });
});

describe("the bin's commands", () => {
  const env = () => ({ ...getDefaultEnvironment(), HOME: home, RESNITCH_API_URL: api.url });

  it("refuses an unknown command", () => {
    const run = spawnSync(process.execPath, [bin, "logn"], { env: env(), encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('unknown command "logn"');
  });

  it("signs out of nothing when nobody signed in", () => {
    const run = spawnSync(process.execPath, [bin, "logout"], { env: env(), encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(`Not signed in to ${api.url}.`);
  });
});
