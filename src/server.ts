import { McpServer } from "@modelcontextprotocol/server";
import pkg from "../package.json" with { type: "json" };
import type { Api } from "./api.ts";
import { registerCatalogTools } from "./tools/catalog.ts";

export const serverName = "resnitch";

export type Deps = { api: Api };

// createServer builds one server instance. serveStdio calls it once per
// connection, so it must not share mutable state between calls.
export function createServer(deps: Deps): McpServer {
  const server = new McpServer({ name: serverName, version: pkg.version });
  registerCatalogTools(server, deps.api);
  return server;
}
