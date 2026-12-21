#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import { cleanLeftovers } from "./installer.ts";
import { createServer } from "./server.ts";

// stdout carries the MCP protocol, so diagnostics go to stderr only.
try {
  const config = loadConfig();
  const api = createApi({ apiUrl: config.apiUrl, token: config.token });
  // Work folders a crashed server left behind; a failure here never stops the server.
  const removed = await cleanLeftovers(config.home, config.cwd).catch((error: unknown) => {
    console.error(`resnitch-mcp: could not clean up work folders: ${(error as Error).message}`);
    return [];
  });
  for (const path of removed) {
    console.error(`resnitch-mcp: removed the unfinished work folder ${path}`);
  }
  serveStdio(() => createServer({ api, home: config.home, cwd: config.cwd }), {
    onerror: (error) => {
      console.error(`resnitch-mcp: ${error.message}`);
    },
  });
} catch (error) {
  console.error(`resnitch-mcp: ${(error as Error).message}`);
  process.exitCode = 1;
}
