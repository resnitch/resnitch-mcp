import * as z from "zod";
import type { LibraryEntry } from "./api.ts";
import { checkName } from "./zip.ts";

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
      return "Nothing was downloaded. To install it, copy the folder hints.path of the GitHub repository hints.repo at hints.ref, after checking that the tree there is hints.tree_sha, into skills_folder, once the user agrees.";
    case "plugin":
      return "Nothing was installed. Add the plugin hints.plugin from the plugin marketplace hints.marketplace (repository hints.marketplace_repo) with the client's plugin commands, once the user agrees.";
    default:
      return "Nothing was installed. Add an MCP server to the client's configuration from hints.packages (npm, pypi or oci) or hints.remotes, once the user agrees. hints.required_env names the variables it needs.";
  }
}

// Curated install facts come from the curated dataset through the API. They are
// checked before an agent sees them, so a bad value cannot steer it to another
// repository, commit or folder.
const githubRepo = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/)
  .refine((repo) => !repo.endsWith("/.") && !repo.endsWith("/.."));
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const repoPath = z.string().refine((path) => {
  try {
    checkName(path);
    return true;
  } catch {
    return false;
  }
});
const upstreamHints = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("skill"),
    repo: githubRepo,
    ref: z.string().max(255),
    tree_sha: commit,
    path: repoPath,
    skill_paths: z.array(repoPath).max(500),
    requires: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
  z.looseObject({
    kind: z.literal("plugin"),
    marketplace_repo: githubRepo,
    marketplace_sha: commit,
  }),
  z.looseObject({ kind: z.literal("mcp") }),
]);

/** A curated listing's install facts, checked; throws when they do not hold. */
export function checkedHints(ref: string, hints: Record<string, unknown> | undefined) {
  const parsed = upstreamHints.safeParse(hints);
  if (!parsed.success) {
    throw new Error(
      `The install facts of ${ref} are not valid; nothing to install. Report the listing to Resnitch.`,
    );
  }
  return parsed.data;
}
