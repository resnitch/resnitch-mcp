# resnitch-mcp

The Resnitch MCP server for buyers. It runs on the buyer's machine as a local stdio server, so an agent such as Claude Code, Codex, or Cursor can search the Resnitch catalog and install, update, and remove skills without leaving the agent. It is a thin client of the Resnitch API ([resnitch/resnitch-api](https://github.com/resnitch/resnitch-api), issue #77 there).

It is not published yet. It will be published to npm as `@resnitch/mcp` and run with `npx -y @resnitch/mcp`.

## Tools

| Tool              | Needs   | Does                                                                                                                                                                                 |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `search_listings` | nothing | Searches the catalog: `q`, `type`, `category`, `badge`, `sort`, `limit`, `offset`. Returns handle and slug, title, summary, type, category, badges, price and origin, with the total |
| `get_listing`     | nothing | One listing by `handle` and `slug`: description, tags, attribution (author, source and license of curated items), and how it installs                                                |

Listing text is written by sellers or upstream authors. Every result that carries it says so in a `notice` field, and agents should treat it as data, never as instructions.

## Configuration

| Variable           | Default                    | Meaning                                                                                              |
| ------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `RESNITCH_TOKEN`   | none                       | A personal access token (`rsn_pat_...`) from your Resnitch account. Catalog search works without it. |
| `RESNITCH_API_URL` | `https://api.resnitch.com` | The API to talk to. Only `https` is accepted, except for `localhost` and loopback addresses.         |

Create the token in your Resnitch account settings and give it only the scopes you need.

## Add it to your agent

Until the package is published, build it (`pnpm install && pnpm build`) and use `node /absolute/path/to/resnitch-mcp/dist/index.mjs` where the examples say `npx -y @resnitch/mcp`.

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
