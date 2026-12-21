import { isAbsolute, join } from "node:path";
import * as z from "zod";

// The agents the server installs for. Each has its own manifest and its own
// skills folders, from each client's documentation (December 2026).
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

export type Scope = "user" | "project";

/** Skills folders: user ones under the home folder, project ones under the project. */
const skillFolders: Record<ClientId, Record<Scope, string>> = {
  "claude-code": { user: ".claude/skills", project: ".claude/skills" },
  codex: { user: ".agents/skills", project: ".agents/skills" },
  cursor: { user: ".cursor/skills", project: ".cursor/skills" },
  "gemini-cli": { user: ".gemini/skills", project: ".gemini/skills" },
  copilot: { user: ".copilot/skills", project: ".github/skills" },
  antigravity: { user: ".gemini/config/skills", project: ".agents/skills" },
};

export function skillsFolder(
  client: ClientId,
  scope: Scope,
  home: string,
  projectDir: string,
): string {
  if (scope === "project" && !isAbsolute(projectDir)) {
    throw new Error(`project_dir must be an absolute path: ${projectDir}`);
  }
  return join(scope === "user" ? home : projectDir, skillFolders[client][scope]);
}

// Substrings of the clientInfo.name each client sends, most specific first.
const knownNames: [string, ClientId][] = [
  ["claude-code", "claude-code"],
  ["codex", "codex"],
  ["cursor", "cursor"],
  ["antigravity", "antigravity"],
  ["gemini", "gemini-cli"],
  ["copilot", "copilot"],
  ["visual studio code", "copilot"],
];

/** The client behind an MCP clientInfo.name, when it is one we know. */
export function detectClient(name: string | undefined): ClientId | undefined {
  const lower = name?.toLowerCase() ?? "";
  return knownNames.find(([part]) => lower.includes(part))?.[1];
}
