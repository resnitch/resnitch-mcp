import type { LibraryEntry } from "./api.ts";

const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The `name` in SKILL.md's frontmatter, which agents expect as the folder name
 * (agentskills.io). The API's scanner already requires it; undefined if absent.
 */
export function skillName(files: Map<string, Buffer>): string | undefined {
  const lines = files.get("SKILL.md")?.toString("utf8").split(/\r?\n/) ?? [];
  if (lines[0] !== "---") {
    return undefined;
  }
  for (const line of lines.slice(1)) {
    if (line === "---") {
      return undefined;
    }
    if (line.startsWith("name:")) {
      const value = line.slice(5).trim().replace(/^["']/, "").replace(/["']$/, "");
      return kebab.test(value) && value.length <= 64 ? value : undefined;
    }
  }
  return undefined;
}

/** What the agent does with a curated listing's install hints; nothing is fetched here. */
export function upstreamStep(type: LibraryEntry["listing"]["type"]): string {
  switch (type) {
    case "skill":
      return "Nothing was downloaded. To install it, copy the folder hints.path of the GitHub repository hints.repo at commit hints.tree_sha into skills_folder, once the user agrees.";
    case "plugin":
      return "Nothing was installed. Add the plugin hints.plugin from the plugin marketplace hints.marketplace (repository hints.marketplace_repo) with the client's plugin commands, once the user agrees.";
    default:
      return "Nothing was installed. Add an MCP server to the client's configuration from hints.packages (npm, pypi or oci) or hints.remotes, once the user agrees. hints.required_env names the variables it needs.";
  }
}
