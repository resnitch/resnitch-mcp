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
    expect(upstreamStep("plugin")).toContain("hints.marketplace is set");
    expect(upstreamStep("plugin")).toContain("show the user hints.installer.command");
  });
});

describe("checkedHints", () => {
  it("accepts every shape the curated dataset uses", () => {
    expect(check("skill", skill)()).toEqual(skill);
    expect(check("plugin", marketplacePlugin)()).toEqual(marketplacePlugin);
    expect(check("plugin", npmPlugin)()).toEqual(npmPlugin);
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
