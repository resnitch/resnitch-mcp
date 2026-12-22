import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkedHints, withoutLoaderEnv } from "../src/skill.ts";
import { connect, testToken } from "./harness.ts";
import { Market } from "./market.ts";

// resnitch-api internal/app/services/catalog/curated_install.go loaderEnv,
// copied as it is there (after resnitch-api#167). When the API's list changes,
// change it here and in src/skill.ts; a name missing from src/skill.ts fails below.
const api = {
  names: [
    "PATH",
    "BASH_ENV",
    "ENV",
    "HOME",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "CONTAINER_HOST",
    "REGISTRY_AUTH_FILE",
    "OPENSSL_CONF",
    "OPENSSL_MODULES",
    "OPENSSL_ENGINES",
    "BROWSER",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "PERL5OPT",
    "PERL5LIB",
    "RUBYOPT",
    "RUBYLIB",
    "GCONV_PATH",
    "ZDOTDIR",
    "TMPDIR",
    "SSLKEYLOGFILE",
  ],
  // Compared in any case, as Windows reads them. The upper-case name grammar
  // refuses other cases first, so only the upper-case names are testable here.
  windowsNames: ["COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"],
  suffixes: ["_PROXY", "_CA_BUNDLE"],
  prefixes: [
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
  ],
};

const pkg = { registry: "npm", name: "x-mcp", version_seen: "1.0.0" };
const mcp = (required_env: string[]) => ({
  kind: "mcp",
  registry_name: null,
  packages: [pkg],
  remotes: [],
  required_env,
});
const check = (required_env: string[]) =>
  withoutLoaderEnv(checkedHints("mcp_package", "resnitch/x", mcp(required_env)));

describe("required_env", () => {
  it.each([
    ...api.names,
    ...api.windowsNames,
    ...api.suffixes.flatMap((suffix) => [`HTTPS${suffix}`, suffix]),
    ...api.prefixes.flatMap((prefix) => [`${prefix}OPTIONS`, prefix]),
  ])("refuses %s, as the API does", (name) => {
    expect(check(["GITHUB_TOKEN", name])).toEqual({
      hints: mcp(["GITHUB_TOKEN"]),
      refused: [name],
    });
  });

  it.each([
    ["a lower-case name", "http_proxy"],
    ["a name with a dash", "MY-TOKEN"],
    ["a name with a value", "TOKEN=x"],
    ["a name that starts with a digit", "1TOKEN"],
    ["an empty name", ""],
    ["a name over 100 characters", "T".repeat(101)],
  ])("refuses %s, as the API does", (_, name) => {
    expect(check([name]).refused).toEqual([name]);
  });

  it("keeps names that only look like a refused one", () => {
    const names = [
      "GITHUB_TOKEN",
      "SUPABASE_ACCESS_TOKEN",
      "_PRIVATE",
      "MY_HOME",
      "PATH_TO_DATA",
      "PROXY_URL",
      "HTTPS_PROXY_URL",
      "NODEJS_KEY",
      "MY_NODE_URL",
      "PYTORCH_HOME",
      "MY_EDITOR",
      "PAGER_DUTY_KEY",
      "TMPDIR_NAME",
      "JAVA_HOME_URL",
      "APPDATA_URL",
      "T".repeat(100),
    ];
    expect(check(names)).toEqual({ hints: mcp(names), refused: [] });
  });

  it("leaves other kinds alone", () => {
    const plugin = checkedHints("plugin", "resnitch/x", {
      kind: "plugin",
      marketplace: "m",
      plugin: "p",
    });
    expect(withoutLoaderEnv(plugin)).toEqual({ hints: plugin, refused: [] });
  });
});

describe("install", () => {
  let home: string | undefined;
  afterEach(async () => {
    if (home !== undefined) {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("leaves refused variables out of a curated MCP listing's hints and reports them", async () => {
    home = await mkdtemp(join(tmpdir(), "resnitch-env-"));
    const market = new Market();
    market.add(
      {
        slug: "mcp",
        type: "mcp_package",
        origin: "curated",
        seller: { handle: "resnitch", display_name: "Resnitch" },
      },
      [],
      {
        kind: "upstream",
        source_url: "https://github.com/a/b",
        hints: mcp(["API_KEY", "NODE_OPTIONS", "HTTPS_PROXY", "http_proxy", "EDITOR"]),
      },
    );
    const session = await connect(market.api, {
      home,
      cwd: home,
      token: testToken,
      clientName: "claude-code",
    });
    const result = await session.call("install", { handle: "resnitch", slug: "mcp" });
    // The server's verdict sits next to refused_remotes, outside the listing's hints.
    expect(result.data).toMatchObject({
      hints: mcp(["API_KEY"]),
      refused_env: ["NODE_OPTIONS", "HTTPS_PROXY", "http_proxy", "EDITOR"],
    });
    expect(result.data).not.toHaveProperty("hints.refused_env");
    expect(result.text).toContain(
      "refused_env lists names this server left out; never ask the user to set them.",
    );
    await session.close();
  });
});
