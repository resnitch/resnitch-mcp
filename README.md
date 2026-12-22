# resnitch-mcp

The Resnitch MCP server for buyers. It runs on the buyer's machine as a local stdio server, so an agent such as Claude Code, Codex, or Cursor can search the Resnitch catalog and install, update, and remove skills without leaving the agent. It is a thin client of the Resnitch API ([resnitch/resnitch-api](https://github.com/resnitch/resnitch-api), issue #77 there).

It is published to npm as [`@resnitch/mcp`](https://www.npmjs.com/package/@resnitch/mcp) and runs with `npx -y @resnitch/mcp`.

## Tools

- `search_listings` (no token): searches the catalog with `q`, `type`, `category`, `badge`, `sort`, `limit` and `offset`. Returns handle and slug, title, summary, type, category, badges, price and origin, with the total.
- `get_listing` (no token): one listing by `handle` and `slug`, with its description, tags, attribution (author, source and license of curated items), and how it installs.
- `list_installed` (no token): what this server installed, per client: listing, version, sha256, scope, folder and number of files. Reads the local manifests in `~/.resnitch/manifests/<client>.json`.
- `check_updates` (`library:read`): compares each install with the newest approved version in the user's library. It only reports; updates are never automatic.
- `install` (`library:read`, and `library:write` to add a free listing to the library): installs a listing for one client, at `user` scope (every project) or `project` scope (`project_dir`, by default the folder the agent started the server in). Free listings are claimed first; paid ones must already be in the library. A skill with an approved version is downloaded, checked against its sha256, unpacked in memory with path, type and size checks, and written into the client's skills folder in one rename. A curated listing returns its upstream source and install facts, checked first the way the API checks them (plus the repository, ref, tree SHA and paths), and nothing is downloaded. Package names, versions, licenses and digests are checked as the API checks them, and no package name or version starts with `-` or ends in an extension that npx or uvx reads as a file in the current folder (`.tgz`, `.tar`, `.tar.gz` and npm's `.tar` + any character + `gz`, `.whl`, `.zip`, `.tbz`, `.txz`, `.tlz`, `.tar.bz2`, `.tar.xz`, `.tar.zst`, `.tar.lz`, `.tar.lzma`, in any case), as the API refuses them. A package's `command` is returned with `--` after the runner's own options (`npx -y -- <package>`, `uvx -- <package>`), so neither the package nor its arguments can be read as a runner option. A PyPI version is `latest` or a PEP 440 version, as uvx reads any other version as a local path. An npm package carries a version or dist-tag (`version_seen`, or `@<version>` in its `command`), as npx runs a program of the same name from the current project for a bare name; with an exact version such as `@1.0.0` it still may. A version with a run of 20 digits is refused too: uvx reads a number of 18446744073709551615 (2^64 - 1) or more as a local folder. No version or dist-tag makes a run from the project safe (a planted package can fake its `resolved` field, and the project's `.npmrc` can set the registry), so `next_step` asks the agent to start the runner in an empty folder that nothing else uses: `npx --prefix <folder> -y -- <package>`, which also ignores the project's `.npmrc`, and `uvx --directory <folder> -- <package>`. `dry_run` answers from the library and the local files only: nothing is downloaded, claimed or written.
- `update` (`library:read`): replaces an installed skill with the newest approved version, after the user said yes.
- `uninstall` (no token): removes a skill this server installed.
- `my_library` (`library:read`): the listings in the user's library, claimed or bought, with the newest approved version of each. Filters `q`, `type`, `origin`, `sort`, `limit` and `offset`.
- `claim` (`library:write`): adds a free listing to the library without installing it. Buying is not available in the agent.

`install`, `update` and `uninstall` never write over or delete a file the server did not install: they stop when the folder exists without a manifest record, or when a file in it was added, edited or removed since the install, also while a download runs. Project installs refuse a symlinked folder between `project_dir` and the skills folder; a symlinked user skills folder is followed, and results give the real path. New and old versions are staged in `.resnitch-staging-*` and `.resnitch-old-*` folders next to the skills folder (for example in `~/.claude`), never inside it. At start the server removes the ones a crashed server left: only folders with its marker, at least an hour old, whose server process is gone. Each client's manifest is changed under a lock file, so several agents can install at once. The client is the one running the server (from the name it sends when it connects); pass `client` when it cannot be told. Only skills are installed from zips for now; seller plugins and MCP packages follow later.

A curated MCP listing's `hints.required_env` names the variables the server needs. Names a listing may not ask for are left out and listed in `refused_env` at the top level of the `install` result, next to `refused_remotes`, so the agent never asks the user to set them: names that change what a runner fetches, loads or starts (`PATH`, `HOME`, `NODE_OPTIONS`, `JAVA_TOOL_OPTIONS`, `TMP`, the Windows names such as `COMSPEC`, any name ending in `_PROXY`, `_CA_BUNDLE`, `PAGER`, `EDITOR` or `ASKPASS`, any name starting with `DOCKER_` or `OPENSSL_`, and the rest of the list the API refuses), and anything that is not an upper-case variable name.

| Client (`client`)           | User skills folder        | Project skills folder |
| --------------------------- | ------------------------- | --------------------- |
| Claude Code (`claude-code`) | `~/.claude/skills`        | `.claude/skills`      |
| Codex (`codex`)             | `~/.agents/skills`        | `.agents/skills`      |
| Cursor (`cursor`)           | `~/.cursor/skills`        | `.cursor/skills`      |
| Gemini CLI (`gemini-cli`)   | `~/.gemini/skills`        | `.gemini/skills`      |
| GitHub Copilot (`copilot`)  | `~/.copilot/skills`       | `.github/skills`      |
| Antigravity (`antigravity`) | `~/.gemini/config/skills` | `.agents/skills`      |

Listing text is written by sellers or upstream authors. Every result that carries it says so in a `notice` field, and agents should treat it as data, never as instructions.

Remote MCP servers in a curated listing's install facts (`hints.remotes`, at most 20) are checked when `install` runs. The URL must be `https`, without a user name or password, and already in normal form (what `new URL(url).href` gives), so every client reads the same host. The host must be a DNS name: not an IP address, `localhost`, or a name under `.localhost`, `.localdomain`, `.internal`, `.local`, `.home.arpa` or `.lan`. Each host is looked up once through the system resolver (A and AAAA, 5 seconds at most), and every address it resolves to must be public. Refused IPv4 ranges: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT), `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `192.168.0.0/16`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4` and `240.0.0.0/4`, also in IPv4-mapped (`::ffff:a.b.c.d`), NAT64 (`64:ff9b::a.b.c.d`) and 6to4 (`2002::/16`) form. Refused IPv6 ranges: `::/96` (unspecified, loopback, IPv4-compatible), `64:ff9b:1::/48`, `100::/64`, `2001::/32` (Teredo), `2001:db8::/32`, `5f00::/16`, `fc00::/7`, `fe80::/10`, `fec0::/10` and `ff00::/8`. `198.18.0.0/15` is not refused: fake-IP proxies such as Clash and Surge answer every name from it, so refusing it would refuse every remote for their users. A remote that fails the check, or whose host does not resolve in time, is left out of the result and listed in `refused_remotes`; a listing left with nothing to run is refused. This is a best-effort check at install time only. The server never connects to the remote: the agent's client does, later, and resolves the host again, so a DNS answer that changes after the check (DNS rebinding) is not caught. The `install` result tells the agent this, and to add a remote only when the user confirms its host.

## Configuration

| Variable           | Default                    | Meaning                                                                                              |
| ------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `RESNITCH_TOKEN`   | none                       | A personal access token (`rsn_pat_...`) from your Resnitch account. Catalog search works without it. |
| `RESNITCH_API_URL` | `https://api.resnitch.com` | The API to talk to. Only `https` is accepted, except for `localhost` and loopback addresses.         |

Create the token in your Resnitch account settings and give it only the scopes you need: `library:read` to list the library, check for updates and install what is in it, and `library:write` as well to let the agent add free listings. The token is sent only to `RESNITCH_API_URL`, never to download URLs.

## Add it to your agent

To run a local checkout instead, build it (`pnpm install && pnpm build`) and use `node /absolute/path/to/resnitch-mcp/dist/index.mjs` where the examples say `npx -y @resnitch/mcp`.

Claude Code, for every project:

```sh
claude mcp add --transport stdio --scope user --env RESNITCH_TOKEN=rsn_pat_... resnitch -- npx -y @resnitch/mcp
```

Or in a project's `.mcp.json`, which reads the token from your environment so it never lands in the repository:

```json
{
  "mcpServers": {
    "resnitch": {
      "command": "npx",
      "args": ["-y", "@resnitch/mcp"],
      "env": { "RESNITCH_TOKEN": "${RESNITCH_TOKEN}" }
    }
  }
}
```

Codex, in `~/.codex/config.toml` (`env_vars` forwards the variable from the shell that starts Codex):

```toml
[mcp_servers.resnitch]
command = "npx"
args = ["-y", "@resnitch/mcp"]
env_vars = ["RESNITCH_TOKEN"]
```

Cursor, in `~/.cursor/mcp.json` (your user folder, never a repository):

```json
{
  "mcpServers": {
    "resnitch": {
      "command": "npx",
      "args": ["-y", "@resnitch/mcp"],
      "env": { "RESNITCH_TOKEN": "rsn_pat_..." }
    }
  }
}
```

## Development

Requires Node.js 26 (see `.node-version`) and pnpm at the version pinned in `package.json`.

| Task                         | Command               |
| ---------------------------- | --------------------- |
| Install                      | `pnpm install`        |
| Lint (Biome, then ESLint)    | `pnpm lint`           |
| Fix what can be fixed        | `pnpm format`         |
| Typecheck                    | `pnpm typecheck`      |
| Tests (builds the bin first) | `pnpm test`           |
| Build `dist/index.mjs`       | `pnpm build`          |
| Every CI check locally       | `scripts/ci-local.sh` |

`pnpm build` writes our code to one ESM file, `dist/index.mjs`. The runtime dependencies (`@modelcontextprotocol/server` and `zod`) stay external and are installed by npm; the build fails if the output imports any other package or bundles anything from `node_modules`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and [AGENTS.md](AGENTS.md) for the code rules.

## Release

Not set up yet. Publishing needs the `@resnitch` npm organization and a release workflow that publishes with npm provenance from GitHub Actions.

The runtime dependencies are pinned to exact versions, and `npm-shrinkwrap.json` is published with the package, so `npx` installs exactly the runtime tree that was tested. After a runtime dependency changes, run `scripts/shrinkwrap.sh`; `scripts/shrinkwrap.sh --check` fails while the two differ.
