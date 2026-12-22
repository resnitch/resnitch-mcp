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
      return "Nothing was installed. When hints.marketplace is set, add the plugin hints.plugin from that plugin marketplace (repository hints.marketplace_repo) with the client's plugin commands, once the user agrees. When hints.installer is set instead, the plugin installs itself from the hints.installer.registry package hints.installer.name: show the user hints.installer.command and the reviewed version hints.installer.version_seen, and run it only after they agree.";
    default:
      return "Nothing was installed. Add an MCP server to the client's configuration from hints.packages (npm, pypi or oci) or hints.remotes, once the user agrees. hints.required_env names the variables it needs. Each URL in hints.remotes has a DNS host that resolved only to public addresses when this server checked it; remotes that did not are left out and listed in refused_remotes. refused_env lists names this server left out; never ask the user to set them. Your client resolves the host again when it connects, and the address can change by then (DNS rebinding), so add a remote only when the user confirms its host.";
  }
}

// Curated install facts come from the curated dataset through the API. They are
// checked before an agent sees them, mirroring the API's own check
// (resnitch-api internal/app/services/catalog/curated_install.go checkInstall:
// unknown keys refused) and stricter where a value names a repository, commit,
// ref or path, so a bad value cannot steer the agent elsewhere.
const githubRepo = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/)
  .refine((repo) => !repo.endsWith("/.") && !repo.endsWith("/.."));
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const gitRef = z.string().regex(/^(?!-)[A-Za-z0-9._/-]{1,255}$/);
const repoPath = z.string().refine((path) => {
  try {
    checkName(path);
    return true;
  } catch {
    return false;
  }
});
const pkgRef = z.strictObject({
  registry: z.enum(["npm", "pypi", "oci"]),
  name: z.string().min(1),
  version_seen: z.string().nullish(),
  license: z.string().nullish(),
  bin: z.boolean().nullish(),
  digest: z.string().nullish(),
  command: z.string().optional(),
});
const skillHints = z.strictObject({
  kind: z.literal("skill"),
  repo: githubRepo,
  ref: gitRef,
  tree_sha: commit,
  path: repoPath,
  skill_paths: z.array(repoPath).min(1).max(500),
  requires: z.array(pkgRef).optional(),
});
// Variables that change what a runner fetches, loads, or runs (a registry, an
// index, a proxy, a CA, a config directory, a git command, a preloaded library,
// a container daemon, a program a tool starts, another runtime's options), as
// the API's loaderEnv lists them (resnitch-api
// internal/app/services/catalog/curated_install.go). Keep the two in step.
const loaderNames = new Set([
  "PATH",
  "BASH_ENV",
  "ENV",
  "HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CONTAINER_HOST",
  "REGISTRY_AUTH_FILE",
  "BROWSER",
  "VISUAL",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "PERL5OPT",
  "PERL5LIB",
  "PERLLIB",
  "RUBYOPT",
  "RUBYLIB",
  "GCONV_PATH",
  "ZDOTDIR",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SSLKEYLOGFILE",
  "LESSOPEN",
  "SHELLOPTS",
  "PS4",
  "PSMODULEPATH",
  // Windows reads names in any case, but the name grammar takes upper case
  // only, so a case variant such as "Path" never gets this far.
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
]);
const loaderSuffixes = ["_PROXY", "_CA_BUNDLE", "PAGER", "EDITOR", "ASKPASS"];
const loaderPrefixes = [
  "NPM_CONFIG_",
  "UV_",
  "PIP_",
  "GIT_",
  "NODE_",
  "PYTHON",
  "LD_",
  "DYLD_",
  "XDG_",
  "COREPACK_",
  "DOCKER_",
  "CONTAINERS_",
  "OPENSSL_",
];

/** Whether a listing may ask the user to set the variable `name`, as the API decides. */
function listingEnv(name: string): boolean {
  return (
    /^[A-Z_][A-Z0-9_]{0,99}$/.test(name) &&
    !loaderNames.has(name) &&
    !loaderSuffixes.some((suffix) => name.endsWith(suffix)) &&
    !loaderPrefixes.some((prefix) => name.startsWith(prefix))
  );
}

const mcpHints = z.strictObject({
  kind: z.literal("mcp"),
  registry_name: z.string().nullish(),
  registry_version: z.string().nullish(),
  packages: z.array(pkgRef),
  remotes: z.array(
    z.strictObject({ transport: z.string().min(1), url: z.url({ protocol: /^https$/ }) }),
  ),
  required_env: z.array(z.string()),
});
const pluginHints = z
  .strictObject({
    kind: z.literal("plugin"),
    marketplace: z.string().min(1).nullish(),
    marketplace_repo: githubRepo.optional(),
    marketplace_sha: commit.optional(),
    plugin: z.string().min(1),
    source: z.unknown().optional(),
    installer: pkgRef.nullish(),
  })
  // Either a marketplace to add the plugin from, or a package that installs it.
  .refine((p) => (p.marketplace == null) !== (p.installer == null));

/** Checked install facts. */
export type Hints =
  z.output<typeof skillHints> | z.output<typeof mcpHints> | z.output<typeof pluginHints>;

const hintsByType: Partial<Record<string, z.ZodType<Hints>>> = {
  skill: skillHints,
  mcp_package: mcpHints.refine((m) => m.packages.length + m.remotes.length > 0),
  mcp_remote: mcpHints.refine((m) => m.remotes.length > 0),
  plugin: pluginHints,
};

/** A curated listing's install facts for its type, checked; throws when they do not hold. */
export function checkedHints(
  type: string,
  ref: string,
  hints: Record<string, unknown> | undefined,
): Hints {
  const parsed = hintsByType[type]?.safeParse(hints);
  if (parsed?.success !== true) {
    throw new Error(
      `The install facts of ${ref} are not valid; nothing to install. Report the listing to Resnitch.`,
    );
  }
  return parsed.data;
}

/**
 * The install facts without the required_env names a listing may not ask for,
 * and those names, so the agent never asks the user to set them.
 */
export function withoutLoaderEnv(hints: Hints): { hints: Hints; refused: string[] } {
  if (hints.kind !== "mcp") {
    return { hints, refused: [] };
  }
  return {
    hints: { ...hints, required_env: hints.required_env.filter(listingEnv) },
    refused: hints.required_env.filter((name) => !listingEnv(name)),
  };
}
