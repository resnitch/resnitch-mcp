#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.ts";

// stdout carries the MCP protocol, so diagnostics go to stderr only.
serveStdio(createServer, {
  onerror: (error) => {
    console.error(`resnitch-mcp: ${error.message}`);
  },
});
