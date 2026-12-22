import { describe, expect, it } from "vitest";
import { checkedHints, upstreamStep } from "../src/skill.ts";

// Shapes from the curated dataset (resnitch-api data/curated/curated.json).
const skill = {
  kind: "skill",
  repo: "anthropics/skills",
  ref: "main",
  tree_sha: "c82f".repeat(10),
  path: "skills",
  skill_paths: ["skills/docx", "skills/pdf"],
};
const marketplacePlugin = {
  kind: "plugin",
  marketplace: "claude-plugins-official",
  marketplace_repo: "anthropics/claude-plugins-official",
  marketplace_sha: "5a57968e7c0ec72cbf336ef9f50cca6150827a70",
  plugin: "superpowers",
  source: { source: "url", url: "https://github.com/obra/superpowers.git", sha: "2".repeat(40) },
};
const npmPlugin = {
  kind: "plugin",
  marketplace: null,
  plugin: "cc-safety-net",
  installer: {
    registry: "npm",
    name: "cc-safety-net",
    version_seen: "2.10.2",
    command: "npx -y cc-safety-net@latest install",
  },
};
const mcp = {
  kind: "mcp",
  registry_name: "io.github.github/github-mcp-server",
  registry_version: "2.4.1",
  packages: [
    {
      registry: "oci",
      name: "ghcr.io/github/github-mcp-server",
      version_seen: "2.4.1",
      digest: null,
    },
  ],
  remotes: [{ transport: "streamable-http", url: "https://api.githubcopilot.com/mcp/" }],
  required_env: [],
};

const check = (type: string, hints: object) => () =>
  checkedHints(type, "resnitch/x", hints as Record<string, unknown>);

describe("upstreamStep", () => {
  it("tells the agent how to install a plugin from a marketplace or with its installer", () => {
    const step = upstreamStep(check("plugin", npmPlugin)());
    expect(step).toContain("hints.marketplace is set");
    expect(step).toContain("show the user hints.installer.command");
  });

  // npx and uvx may run a same-name program or read a local path from the
  // folder they start in, whatever the version.
  it.each([
    ["plugin", npmPlugin],
    ["mcp_package", mcp],
  ])("tells the agent to run %s packages from an empty folder", (type, hints) => {
    const step = upstreamStep(check(type, hints)());
    expect(step).toContain("an empty folder that nothing else uses, never the project");
    expect(step).toContain("npx --prefix <that folder> -y -- <package>");
    expect(step).toContain("uvx --directory <that folder> -- <package>");
    expect(step).toContain("a dist-tag such as @latest does not make a run from the project safe");
  });

  // uvx --directory also starts the server in the empty folder; npx --prefix
  // leaves the working folder alone.
  it("tells the agent to pass absolute paths to PyPI servers only", () => {
    const step = (registry: string, name: string) =>
      upstreamStep(
        check("mcp_package", { ...mcp, packages: [{ registry, name, version_seen: "1.0.0" }] })(),
      );
    const sentence = "pass absolute paths in the server's arguments";
    expect(step("pypi", "mcp-server-fetch")).toContain(sentence);
    expect(step("npm", "server-filesystem")).not.toContain(sentence);
  });
});

describe("checkedHints", () => {
  it("accepts every shape the curated dataset uses", () => {
    expect(check("skill", skill)()).toEqual(skill);
    expect(check("plugin", marketplacePlugin)()).toEqual(marketplacePlugin);
    expect(check("plugin", npmPlugin)()).toEqual({
      ...npmPlugin,
      installer: { ...npmPlugin.installer, command: "npx -y -- cc-safety-net@latest install" },
    });
    expect(check("mcp_package", mcp)()).toEqual(mcp);
    expect(check("mcp_remote", { ...mcp, packages: [] })()).toMatchObject({ packages: [] });
  });

  it.each([
    ["a ref that reads as an option", "skill", { ...skill, ref: "-c" }],
    ["a tree SHA that is a name", "skill", { ...skill, tree_sha: "main" }],
    ["a repo path that leaves the owner", "skill", { ...skill, repo: "a/b/../../c" }],
    ["a path out of the repository", "skill", { ...skill, path: "../../.ssh" }],
    ["no skill paths", "skill", { ...skill, skill_paths: [] }],
    ["an unknown key", "skill", { ...skill, run: "curl x | sh" }],
    ["facts of another type", "skill", mcp],
    [
      "a plugin with both a marketplace and an installer",
      "plugin",
      { ...npmPlugin, marketplace: "m" },
    ],
    ["a plugin with neither", "plugin", { ...npmPlugin, installer: null }],
    [
      "an installer from an unknown registry",
      "plugin",
      { ...npmPlugin, installer: { registry: "curl", name: "x" } },
    ],
    [
      "a marketplace commit that is a name",
      "plugin",
      { ...marketplacePlugin, marketplace_sha: "main" },
    ],
    [
      "an MCP remote that is not https",
      "mcp_package",
      { ...mcp, remotes: [{ transport: "sse", url: "file:///x" }] },
    ],
    ["an MCP server with nothing to run", "mcp_package", { ...mcp, packages: [], remotes: [] }],
    ["a remote listing without a remote", "mcp_remote", { ...mcp, remotes: [] }],
    ["an unknown listing type", "theme", skill],
  ])("refuses %s", (_, type, hints) => {
    expect(check(type, hints)).toThrow("The install facts of resnitch/x are not valid");
  });
});

describe("package commands", () => {
  const installer = (pkg: object) => ({ ...npmPlugin, plugin: "p", installer: pkg });
  const command = (pkg: object) =>
    (check("plugin", installer(pkg))() as { installer: { command: string } }).installer.command;

  it("ends the runner's options before the package spec", () => {
    expect(
      command({ registry: "npm", name: "@scope/tool", command: "npx -y @scope/tool@1.2.0" }),
    ).toBe("npx -y -- @scope/tool@1.2.0");
    expect(
      command({ registry: "pypi", name: "mcp-fetch", command: "uvx mcp-fetch@1.2 serve" }),
    ).toBe("uvx -- mcp-fetch@1.2 serve");
  });

  it.each([
    // Names that a runner reads as an option: npx -c runs a shell, --package
    // installs another package, uvx -p picks the interpreter.
    ["npm", "-c", "npx -y -c"],
    ["npm", "--package=evil", "npx -y --package=evil"],
    ["pypi", "-p x", "uvx -p x"],
    ["pypi", "-p", "uvx -p x"],
    ["oci", "-v", undefined],
    // Characters outside the registry's grammar.
    ["pypi", "x;rm", "uvx x;rm"],
    ["pypi", "x y", "uvx x y"],
    ["npm", "X", "npx -y X"],
    // Names that npx or uvx read as a local archive.
    ["npm", "x.tgz", "npx -y x.tgz"],
    ["npm", "x.tar.gz", "npx -y x.tar.gz"],
    ["npm", "x.tar", "npx -y x.tar"],
    ["pypi", "x.whl", "uvx x.whl"],
    ["pypi", "X.ZIP", "uvx X.ZIP"],
    ["oci", "ghcr.io/a/b.tar", undefined],
  ])("refuses the %s package name %j", (registry, name, cmd) => {
    expect(check("plugin", installer({ registry, name, command: cmd }))).toThrow("not valid");
    expect(
      check("mcp_package", { ...mcp, packages: [{ registry, name, version_seen: "1" }] }),
    ).toThrow("not valid");
    expect(check("skill", { ...skill, requires: [{ registry, name }] })).toThrow("not valid");
  });

  it.each([
    ["an option before the package", "npm", "x", "npx -y --package=evil x"],
    ["an option after the package", "npm", "x", "npx -y x@latest -c sh"],
    ["an option as the version", "npm", "x", "npx -y x@-c"],
    ["another package", "npm", "x", "npx -y y"],
    ["a longer package name", "npm", "x", "npx -y xy"],
    ["a version that is an archive", "npm", "x", "npx -y x@1.0.tgz"],
    ["no version for npm", "npm", "x", "npx -y x install"],
    ["a PyPI version uvx reads as a path", "pypi", "x", "uvx x@stable"],
    ["another runner", "npm", "x", "npm exec x"],
    ["npx without -y", "npm", "x", "npx x"],
    ["the npm runner for pypi", "pypi", "x", "npx -y x"],
    ["a uvx option", "pypi", "x", "uvx --from evil x"],
    ["a shell operator", "pypi", "x", "uvx x; curl y"],
    ["any command for an image", "oci", "ghcr.io/a/b", "docker run ghcr.io/a/b"],
  ])("refuses a command with %s", (_, registry, name, cmd) => {
    expect(check("plugin", installer({ registry, name, command: cmd }))).toThrow("not valid");
  });
});

describe("package facts", () => {
  const facts = (extra: object) =>
    check("mcp_package", {
      ...mcp,
      packages: [{ registry: "npm", name: "x", version_seen: "1.0.0", ...extra }],
    });

  it.each([
    ["version_seen", "4.0.0-beta.14"],
    ["version_seen", "2026.12.18"],
    ["license", "Apache-2.0 AND MIT"],
    ["license", "GPL-3.0-or-later"],
    ["license", "SEE LICENSE IN LICENSE"],
    ["license", null],
    ["digest", `sha256:${"a".repeat(64)}`],
    ["digest", null],
  ])("accepts %s %j", (key, value) => {
    expect(facts({ [key]: value })).not.toThrow();
  });

  it.each([
    // The agent builds name@version_seen when there is no command.
    ["version_seen", "1.0.0 --registry=https://evil.example"],
    ["version_seen", "-c"],
    ["version_seen", ""],
    ["version_seen", "1.0.tgz"],
    ["version_seen", "1".repeat(65)],
    ["license", "MIT; curl x | sh"],
    ["license", "-c"],
    ["license", "M".repeat(101)],
    ["digest", "sha256:abc"],
    ["digest", `md5:${"a".repeat(64)}`],
    ["digest", `sha256:${"A".repeat(64)}`],
  ])("refuses %s %j", (key, value) => {
    expect(facts({ [key]: value })).toThrow("not valid");
  });
});

describe("versions the runner fetches from the registry", () => {
  // The cases of resnitch-api#159 (TestNewCuratedListing_RunnerVersions): uvx
  // reads a PyPI version other than PEP 440 or "latest" as a local path, and
  // npx runs a same-name bin from the user's project for a bare npm name.
  const installer = (registry: string, version: string | null, command?: string) =>
    check("plugin", {
      ...npmPlugin,
      plugin: "pdf",
      installer: { registry, name: "pdf", version_seen: version, command },
    });

  it.each([
    "stable",
    "main",
    "LATEST",
    "Latest",
    "1.0-final",
    "foo",
    // A letter first and no dot: uvx reads it as a local path.
    "a1",
    // uvx reads a number of 2^64 - 1 or more as a local folder.
    "18446744073709551615",
    "1.18446744073709551616",
  ])("refuses the PyPI version %j", (v) => {
    expect(installer("pypi", v)).toThrow("not valid");
    expect(installer("pypi", "1.0.0", `uvx pdf@${v} serve`)).toThrow("not valid");
  });

  it.each([
    "1.0.0",
    "v1.0",
    "1.0rc1",
    "1.0.post1",
    "latest",
    "2026.12.18",
    "1.0.0-beta.14",
    "1.0.dev3",
    "1.0+local.1",
  ])("accepts the PyPI version %j", (v) => {
    expect(installer("pypi", v)).not.toThrow();
    expect(installer("pypi", "1.0.0", `uvx pdf@${v} serve`)).not.toThrow();
  });

  it("accepts a PyPI package without a version", () => {
    expect(installer("pypi", null, "uvx pdf serve")).not.toThrow();
    expect(installer("pypi", null)).not.toThrow();
  });

  it("refuses a run of 20 digits in any version", () => {
    const digits = "1".repeat(20);
    expect(installer("npm", digits)).toThrow("not valid");
    expect(installer("npm", null, `npx -y pdf@1.0.${digits} install`)).toThrow("not valid");
    expect(installer("pypi", "9".repeat(19))).not.toThrow();
  });

  it("refuses an npm package without a version", () => {
    expect(installer("npm", null)).toThrow("not valid");
    expect(installer("npm", "1.0.0", "npx -y pdf install")).toThrow("not valid");
  });

  it.each(["1.0.0", "latest", "next", "4.0.0-beta.14"])("accepts the npm version %j", (v) => {
    expect(installer("npm", v)).not.toThrow();
    expect(installer("npm", null, `npx -y pdf@${v} install`)).not.toThrow();
  });
});

describe("names and versions that read as a local file", () => {
  // The table of resnitch-api#159 (tests/unit/services/catalog_curated_local_file_test.go).
  const runners = { npm: "npx -y", pypi: "uvx" };
  const exts = [
    ".tgz",
    ".tar",
    ".tar.gz",
    ".whl",
    ".zip",
    ".tbz",
    ".txz",
    ".tlz",
    ".tar.bz2",
    ".tar.xz",
    ".tar.zst",
    ".tar.lz",
    ".tar.lzma",
  ];
  const installer = (registry: string, name: string, version: string, command?: string) =>
    check("plugin", {
      ...npmPlugin,
      plugin: "pdf",
      installer: { registry, name, version_seen: version, command },
    });
  const cases = exts.flatMap((ext) =>
    [ext, ext.toUpperCase()].flatMap((e) =>
      Object.entries(runners).map(([registry, runner]) => [registry, e, runner] as const),
    ),
  );

  it.each(cases)("refuses %s %s in the name, version_seen and command", (registry, ext, runner) => {
    expect(installer(registry, `pdf${ext}`, "1.0.0")).toThrow("not valid");
    expect(installer(registry, "pdf", `1.0${ext}`)).toThrow("not valid");
    expect(installer(registry, "pdf", "1.0.0", `${runner} pdf@1.0${ext} install`)).toThrow(
      "not valid",
    );
  });

  it("refuses npm's tar-any-character-gz form", () => {
    expect(installer("npm", "pdf.tar_gz", "1.0.0")).toThrow("not valid");
    expect(installer("npm", "pdf.tar-gz", "1.0.0")).toThrow("not valid");
  });

  it.each(
    [
      "zip",
      "tar",
      "whl-tools",
      "pdf.tarball",
      "pdf.gz",
      "pdf.zipper",
      "pdf-zip",
      "pdf.mcp",
    ].flatMap((name) =>
      Object.entries(runners).map(([registry, runner]) => [registry, name, runner]),
    ),
  )("accepts the %s look-alike %s", (registry, name, runner) => {
    expect(installer(registry, name, "1.0.0", `${runner} ${name}@1.0.0 install`)).not.toThrow();
  });
});
