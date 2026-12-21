import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

// Starts the built bin (pnpm test builds it first) the way a client does.
const bin = fileURLToPath(new URL("../dist/index.mjs", import.meta.url));

describe("the bin over stdio", () => {
  let client: Client | undefined;
  afterEach(async () => {
    await client?.close();
  });

  it("identifies itself", async () => {
    client = new Client({ name: "e2e", version: "0.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin] }));
    expect(client.getServerVersion()).toMatchObject({ name: "resnitch", version: pkg.version });
  });
});
