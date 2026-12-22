import * as z from "zod";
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
export function upstreamStep(hints: Hints): string {
  switch (hints.kind) {
    case "skill":
      return "Nothing was downloaded. To install it, copy the folder hints.path of the GitHub repository hints.repo at hints.ref, after checking that the tree there is hints.tree_sha, into skills_folder, once the user agrees.";
    case "plugin":
      return "Nothing was installed. When hints.marketplace is set, add the plugin hints.plugin from that plugin marketplace (repository hints.marketplace_repo) with the client's plugin commands, once the user agrees. When hints.installer is set instead, the plugin installs itself from the hints.installer.registry package hints.installer.name: show the user hints.installer.command and the reviewed version hints.installer.version_seen, and run it only after they agree. Run it from an empty folder that nothing else uses, never the project: npm with npx --prefix <that folder> -y -- <package>, PyPI with uvx --directory <that folder> -- <package>. A version or a dist-tag such as @latest does not make a run from the project safe.";
    default: {
      const step =
        "Nothing was installed. Add an MCP server to the client's configuration from hints.packages (npm, pypi or oci) or hints.remotes, once the user agrees. hints.required_env names the variables it needs. Each URL in hints.remotes has a DNS host that resolved only to public addresses when this server checked it; remotes that did not are left out and listed in refused_remotes. refused_env lists names this server left out; never ask the user to set them. Your client resolves the host again when it connects, and the address can change by then (DNS rebinding), so add a remote only when the user confirms its host. Start a package's runner in an empty folder that nothing else uses, never the project: npx --prefix <that folder> -y -- <package> for npm, uvx --directory <that folder> -- <package> for PyPI. A version or a dist-tag such as @latest does not make a run from the project safe.";
      return hints.packages.some((p) => p.registry === "pypi")
        ? `${step} uvx --directory also makes that empty folder the server's working folder, so pass absolute paths in the server's arguments.`
        : step;
    }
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
// Package names as each registry defines them, as the API checks them. None
// starts with "-", so no name reads as a runner option. An image is a first
// component (a host, with an optional port) and one or more path components.
const ociFirst = /^[a-z0-9]+([._-][a-z0-9]+)*(:\d+)?$/;
const ociPath = /^[a-z0-9]+(([._]|__|-+)[a-z0-9]+)*$/;
const packageNames: Record<"npm" | "pypi" | "oci", (name: string) => boolean> = {
  npm: (name) => /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,213}$/.test(name),
  pypi: (name) => /^[A-Za-z0-9]([A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/.test(name),
  oci: (name) => {
    const [first = "", ...path] = name.split("/");
    return ociFirst.test(first) && path.length > 0 && path.every((c) => ociPath.test(c));
  },
};
// What npx or uvx reads as a file in the user's current folder instead of a
// registry package, also after "@": npm takes .tgz, .tar, and "tar" + any
// character + "gz" (its own pattern, any case); uv takes .whl and source
// archives. The same pattern as the API's localFile (resnitch-api#159).
const archive = /\.(tgz|tar|tar.gz|tbz|txz|tlz|tar\.(bz2|xz|zst|lz|lzma)|whl|zip)$/i;
// A version as the API checks it, and never an archive name, so name@version
// stays one registry spec when the agent builds a command from it.
const version = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/)
  .refine((v) => !archive.test(v));
// An SPDX expression or npm's "SEE LICENSE IN <file>", as the API checks it.
const spdx = /^[A-Za-z0-9][A-Za-z0-9.+-]*( (AND|OR|WITH) [A-Za-z0-9][A-Za-z0-9.+-]*)*$/;
const license = z
  .string()
  .max(100)
  .refine((l) => spdx.test(l) || /^SEE LICENSE IN [A-Za-z0-9._-]{1,100}$/.test(l));
// A PEP 440 version, the API's pep440 with \d for [0-9]; uvx reads any other "@version"
// but "latest" as a local path.
const pep440 =
  // eslint-disable-next-line sonarjs/regex-complexity -- the API's pattern as it is, so the two stay in step
  /^v?\d+(\.\d+)*([-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?\d*)?(-\d+|[-_.]?(post|rev|r)[-_.]?\d*)?([-_.]?dev[-_.]?\d*)?(\+[a-z0-9]+([-_.][a-z0-9]+)*)?$/i;

/**
 * Whether v, after "@", is a version the registry's runner fetches from the
 * registry, as the API's runnerVersion decides: no archive name, and for PyPI
 * only "latest" or a PEP 440 version. Also no run of 20 digits: uvx reads a
 * version with a number of 18446744073709551615 (2^64 - 1) or more as a local
 * folder.
 */
function runnerVersion(registry: string, v: string): boolean {
  return (
    version.safeParse(v).success &&
    !/\d{20}/.test(v) &&
    (registry !== "pypi" || v === "latest" || pep440.test(v))
  );
}

// The runner a registry's command starts with, as the API allows it. Nothing
// else may run a package; oci has no command.
const runners: Partial<Record<string, string>> = { npm: "npx -y", pypi: "uvx" };
// After the package: an optional version, then plain arguments, none an option.
const specTail = /^(@[A-Za-z0-9][A-Za-z0-9.+_-]*)?( [A-Za-z0-9][A-Za-z0-9._=-]*)*$/;

/**
 * The package's command with "--" after the runner's options, so nothing after
 * it is read as one (`npx -- <pkg>[@<version>] [args...]` in `npm exec --help`;
 * uvx takes "--" the same way). Undefined unless the command is the registry's
 * runner, the package at a version the runner fetches (required for npm, as
 * npx runs a same-name bin from the user's project for a bare name), and plain
 * arguments.
 */
function endOptions(registry: string, name: string, command: string): string | undefined {
  const runner = runners[registry];
  if (runner === undefined || !command.startsWith(`${runner} ${name}`)) {
    return undefined;
  }
  const spec = command.slice(runner.length + 1);
  const [pkg = ""] = spec.split(" ", 1);
  const versioned =
    pkg === name ? registry !== "npm" : runnerVersion(registry, pkg.slice(name.length + 1));
  return specTail.test(spec.slice(name.length)) && versioned ? `${runner} -- ${spec}` : undefined;
}

const pkgRef = z
  .strictObject({
    registry: z.enum(["npm", "pypi", "oci"]),
    name: z.string(),
    version_seen: version.nullish(),
    license: license.nullish(),
    bin: z.boolean().nullish(),
    digest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .nullish(),
    command: z.string().optional(),
  })
  .refine((p) => packageNames[p.registry](p.name) && !archive.test(p.name))
  .refine((p) => p.version_seen == null || runnerVersion(p.registry, p.version_seen))
  // Clients run name@version_seen when there is no command, and npx runs a
  // same-name bin from the user's project first for a bare name, so an npm
  // package needs one or the other, as the API requires.
  .refine((p) => p.registry !== "npm" || p.version_seen != null || p.command !== undefined)
  .transform((p, ctx) => {
    if (p.command === undefined) {
      return p;
    }
    const command = endOptions(p.registry, p.name, p.command);
    if (command === undefined) {
      ctx.issues.push({ code: "custom", message: "not a runner command", input: p.command });
      return z.NEVER;
    }
    return { ...p, command };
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
