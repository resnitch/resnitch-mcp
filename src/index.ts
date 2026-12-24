#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createApi } from "./api.ts";
import { apiToken, login, logout } from "./auth/login.ts";
import { createStore } from "./auth/store.ts";
import { loadConfig } from "./config.ts";
import { cleanLeftovers } from "./installer.ts";
import { createServer } from "./server.ts";

// stdout carries the MCP protocol, so diagnostics go to stderr only.
try {
  const config = loadConfig();
  const auth = { apiUrl: config.apiUrl, store: createStore({ home: config.home }) };
  const command = process.argv[2];
  if (command === "login") {
    if (config.token !== undefined) {
      console.error("resnitch-mcp: RESNITCH_TOKEN is set, and it wins over this sign-in.");
    }
    await login(auth);
  } else if (command === "logout") {
    await logout(auth);
  } else if (command !== undefined) {
    throw new Error(
      `unknown command ${JSON.stringify(command)}. Use login, logout, or no command to serve MCP over stdio.`,
    );
  } else {
    const api = createApi({ apiUrl: config.apiUrl, token: apiToken(config.token, auth) });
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
  }
} catch (error) {
  console.error(`resnitch-mcp: ${(error as Error).message}`);
  process.exitCode = 1;
}
