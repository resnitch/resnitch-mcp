#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import { createServer } from "./server.ts";

// stdout carries the MCP protocol, so diagnostics go to stderr only.
try {
  const config = loadConfig();
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  serveStdio(() => createServer({ api, home: config.home, cwd: config.cwd }), {
    onerror: (error) => {
      console.error(`resnitch-mcp: ${error.message}`);
    },
  });
} catch (error) {
  console.error(`resnitch-mcp: ${(error as Error).message}`);
  process.exitCode = 1;
}
