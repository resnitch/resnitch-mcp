import { McpServer } from "@modelcontextprotocol/server";
import pkg from "../package.json" with { type: "json" };

export const serverName = "resnitch";

// createServer builds one server instance. serveStdio calls it once per
// connection, so it must not share mutable state between calls.
export function createServer(): McpServer {
  return new McpServer({ name: serverName, version: pkg.version });
}
