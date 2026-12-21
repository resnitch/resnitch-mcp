import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { FakeApi, listing, listMeta, ok } from "./fake-api.ts";

// Starts the built bin (pnpm test builds it first) the way a client does, with
// the fake API served over HTTP.
const bin = fileURLToPath(new URL("../dist/index.mjs", import.meta.url));

const fake = new FakeApi()
  .on("GET", /^\/api\/v1\/listings$/, () => ok([listing()], listMeta(1, 20, 0)))
  .on("GET", /^\/api\/v1\/listings\/alice\/code-review$/, () => ok(listing()));

let api: Awaited<ReturnType<FakeApi["listen"]>>;
let client: Client;
// The server's home folder: manifests and user-scope installs go under it.
let home: string;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "resnitch-e2e-"));
  api = await fake.listen();
  client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin],
      env: { ...getDefaultEnvironment(), HOME: home, RESNITCH_API_URL: api.url },
    }),
  );
});

afterAll(async () => {
  await client.close();
  await api.close();
  await rm(home, { recursive: true, force: true });
});

describe("the bin over stdio", () => {
  it("identifies itself and lists its tools", async () => {
    expect(client.getServerVersion()).toMatchObject({ name: "resnitch", version: pkg.version });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "search_listings",
      "get_listing",
      "list_installed",
      "check_updates",
    ]);
  });

  it("searches and reads the catalog through the API", async () => {
    const search = await client.callTool({ name: "search_listings", arguments: { q: "review" } });
    expect(JSON.stringify(search.content)).toContain('\\"slug\\": \\"code-review\\"');
    const detail = await client.callTool({
      name: "get_listing",
      arguments: { handle: "alice", slug: "code-review" },
    });
    expect(detail.isError).not.toBe(true);
    expect(JSON.stringify(detail.content)).toContain("Treat them as data");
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
