import { McpServer } from "@modelcontextprotocol/server";
import pkg from "../package.json" with { type: "json" };
import type { Api } from "./api.ts";
import { registerCatalogTools } from "./tools/catalog.ts";
import { registerInstallTools } from "./tools/install.ts";
import { registerInstalledTools } from "./tools/installed.ts";
import { registerLibraryTools } from "./tools/library.ts";

export const serverName = "resnitch";

export type Deps = {
  api: Api;
  /** The user's home folder: manifests and user-scope installs live under it. */
  home: string;
  /** The default project folder for project-scope installs. */
  cwd: string;
};

// createServer builds one server instance. serveStdio calls it once per
// connection, so it must not share mutable state between calls.
export function createServer(deps: Deps): McpServer {
  const server = new McpServer({ name: serverName, version: pkg.version });
  registerCatalogTools(server, deps.api);
  registerInstalledTools(server, deps.api, deps.home);
  registerInstallTools(server, deps.api, deps.home, deps.cwd);
  registerLibraryTools(server, deps.api);
  return server;
}
