import * as z from "zod";

// The agents the server installs for. Each has its own manifest.
export const clientIds = [
  "claude-code",
  "codex",
  "cursor",
  "gemini-cli",
  "copilot",
  "antigravity",
] as const;
export type ClientId = (typeof clientIds)[number];
export const clientId = z.enum(clientIds);
