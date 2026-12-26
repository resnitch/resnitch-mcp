# Resnitch MCP

[![npm](https://img.shields.io/npm/v/@resnitch/mcp)](https://www.npmjs.com/package/@resnitch/mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-black)](LICENSE)

Find, install and update Agent Skills from [Resnitch](https://resnitch.com) without leaving your agent.

`@resnitch/mcp` is a small MCP server that runs on your machine. Once it is added to Claude Code, Codex, Cursor or another MCP client, you can ask your agent things like:

- "Find a skill for filling in PDF forms."
- "Install it for this project only."
- "Are any of my skills out of date?"

Every download is checked against its published SHA-256 hash before it touches your disk. The server never overwrites or deletes a file it did not install.

## Quick start

You need Node.js 22.2 or later.

**Claude Code**

```sh
claude mcp add --env RESNITCH_TOKEN=rsn_pat_... --transport stdio --scope user resnitch -- npx -y @resnitch/mcp
```

Replace `rsn_pat_...` with your token. The server stops if the token is not a valid one, so to search only, leave `--env RESNITCH_TOKEN=...` out: searching the catalog works without a token. You need one to install from your library. See [Personal access token](#personal-access-token).

<details>
<summary><strong>Claude Code, per project (<code>.mcp.json</code>)</strong></summary>

The token is read from your environment, so it never lands in the repository.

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

</details>

<details>
<summary><strong>Codex (<code>~/.codex/config.toml</code>)</strong></summary>

`env_vars` forwards the token from the shell that starts Codex.

```toml
[mcp_servers.resnitch]
command = "npx"
args = ["-y", "@resnitch/mcp"]
env_vars = ["RESNITCH_TOKEN"]
```

</details>

<details>
<summary><strong>Cursor (<code>~/.cursor/mcp.json</code>)</strong></summary>

Keep this file in your user folder, never in a repository.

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

</details>

Other MCP clients work the same way: run `npx -y @resnitch/mcp` over stdio and pass `RESNITCH_TOKEN` in its environment.

## Personal access token

Make the token in the Resnitch app. It works for every account, including one created with Google or one with two-factor authentication.

1. Sign in at [app.resnitch.com/sign-in](https://app.resnitch.com/sign-in).
2. Open your profile and pick the **Token API** tab, or go to [app.resnitch.com/profile?tab=tokens](https://app.resnitch.com/profile?tab=tokens).
3. Name the token, pick how long it lasts (7 days to 1 year), and select the scopes in the table below. The app is in Indonesian, so the table also gives each scope's label there.
4. Copy the token. It is shown once; Resnitch stores only its hash.

Give it only the scopes you need. `library:write` does not include `library:read`, so select both if the agent should also add free listings. The server does not use `profile:read` (Baca profil).

| Scope           | Label in the app     | Lets the agent                                                                                  |
| --------------- | -------------------- | ----------------------------------------------------------------------------------------------- |
| `library:read`  | Baca pustaka         | List your library, check for updates, install what you own                                      |
| `library:write` | Klaim listing gratis | Add free listings to your library, which `install` does first for a free listing you do not own |

A token cannot be renewed. Before it expires, make a new one, and revoke the old one on the same tab. The token is sent only to the Resnitch API, never to download links or any other host.

### With the API

You can also create the token with the API. You need an account with a password; if you sign in with Google, make the token in the app. The steps use `curl` and [`jq`](https://jqlang.org).

```sh
# Sign in. The password is not echoed and stays out of your shell history.
printf 'Email: '; read -r EMAIL
printf 'Password: '; stty -echo; IFS= read -r PASSWORD; stty echo; echo
ACCESS_TOKEN=$(jq -n --arg email "$EMAIL" --arg password "$PASSWORD" '{email: $email, password: $password}' |
  curl -s -X POST https://api.resnitch.com/api/v1/auth/login -H "Content-Type: application/json" -d @- |
  jq -r .data.access_token)
unset PASSWORD

# Create the token. It is printed once; Resnitch stores only its hash.
curl -s -X POST https://api.resnitch.com/api/v1/tokens \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "my agent", "scopes": ["library:read"], "expires_in_days": 90}' |
  jq -r .data.token
unset ACCESS_TOKEN
```

If the last step prints `null`, the email or password was wrong, the account uses two-factor authentication (use the app instead), there were too many sign-ins in the last minute (wait a minute and try again), you already have 20 active tokens (revoke one in the app), or the API refused a value you changed. `expires_in_days` is 1 to 365, and `scopes` takes the scopes in the table above.

## What your agent can do

| Tool              | What it does                                                         | Token                                                           |
| ----------------- | -------------------------------------------------------------------- | --------------------------------------------------------------- |
| `search_listings` | Search the catalog by keyword, type, category or badge               | none                                                            |
| `get_listing`     | Show one listing: description, tags, attribution and how it installs | none                                                            |
| `my_library`      | List what you have claimed or bought, with the newest version        | `library:read`                                                  |
| `claim`           | Add a free listing to your library                                   | `library:write`                                                 |
| `install`         | Install a listing for one client, for you or for one project         | `library:read`, and `library:write` to add a free listing first |
| `check_updates`   | Report newer approved versions, with their changelog and scan        | `library:read`                                                  |
| `update`          | Replace an installed skill with its newest version, once you agree   | `library:read`                                                  |
| `list_installed`  | Show what this server installed, per client                          | none                                                            |
| `uninstall`       | Remove a skill this server installed                                 | none                                                            |

A few things to know:

- Updates are never automatic. `check_updates` only reports, and the agent asks you before it runs `update`. For each newer version it shows the changelog the seller wrote, cut at 1,000 characters, and its scan and when it ran: `clean` when the scan made no CAUTION recommendation and found nothing above MEDIUM (it may still have lower findings), or `flagged` when it asked the reviewer to look closely before approving. The scan is `null` when no finished scan is recorded. `update` with `dry_run` shows the same, with the full changelog, before anything changes, and names the files you changed since the install, which `update` refuses to replace. A changelog or scan that the API does not send yet, or that this server cannot read, is left out; without a scan the result is unknown, not clean.
- Buying will happen in the [Resnitch app](https://app.resnitch.com), not in the agent. Paid listings must be in your library before they can be installed.
- Skills are installed from their reviewed zip. Curated listings, which point to an upstream project, return its install details instead, and nothing is downloaded. Seller plugins and MCP packages are not installed from zips yet.
- Text in a listing, and a version's changelog, is written by its seller or author, and every result marks it as untrusted. Your agent should treat it as information, not as instructions.

## Where skills are installed

The server detects the client from the name it sends when it connects. Pass `client` when it cannot tell.

| Client         | `client`      | For you (user scope)      | For one project  |
| -------------- | ------------- | ------------------------- | ---------------- |
| Claude Code    | `claude-code` | `~/.claude/skills`        | `.claude/skills` |
| Codex          | `codex`       | `~/.agents/skills`        | `.agents/skills` |
| Cursor         | `cursor`      | `~/.cursor/skills`        | `.cursor/skills` |
| Gemini CLI     | `gemini-cli`  | `~/.gemini/skills`        | `.gemini/skills` |
| GitHub Copilot | `copilot`     | `~/.copilot/skills`       | `.github/skills` |
| Antigravity    | `antigravity` | `~/.gemini/config/skills` | `.agents/skills` |

What it installed is recorded in `~/.resnitch/manifests/<client>.json`.

## Safety

- **Verified downloads.** Each zip is checked against its SHA-256 hash, then unpacked in memory with checks on paths, file types and sizes, and moved into place in one step.
- **Your files stay yours.** Install, update and uninstall stop if a folder was not created by this server, or if a file in it was added, changed or removed since the install.
- **Checked install details.** Package names, versions, environment variables and remote server addresses from curated listings are checked before your agent sees them. Anything unsafe is left out or refused, with the reason.
- **One destination for your token.** It goes only to the API at `RESNITCH_API_URL`, over HTTPS.

The full list of checks, and what each one refuses, is in [How the server works](docs/how-it-works.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Configuration

| Variable           | Default                    | Description                                                             |
| ------------------ | -------------------------- | ----------------------------------------------------------------------- |
| `RESNITCH_TOKEN`   | none                       | Your personal access token (`rsn_pat_...`)                              |
| `RESNITCH_API_URL` | `https://api.resnitch.com` | The API to use. HTTPS only, except `localhost` and loopback for testing |

## Development

You need Node.js 26 (see `.node-version`) and the pnpm version pinned in `package.json`.

| Task                         | Command               |
| ---------------------------- | --------------------- |
| Install                      | `pnpm install`        |
| Lint (Biome, then ESLint)    | `pnpm lint`           |
| Fix what can be fixed        | `pnpm format`         |
| Typecheck                    | `pnpm typecheck`      |
| Tests (builds the bin first) | `pnpm test`           |
| Build `dist/index.mjs`       | `pnpm build`          |
| Every CI check locally       | `scripts/ci-local.sh` |

To try a local build in your agent, use `node /absolute/path/to/resnitch-mcp/dist/index.mjs` in place of `npx -y @resnitch/mcp`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and [AGENTS.md](AGENTS.md) for the code rules.

## Releases

Versions come from [release-please](https://github.com/googleapis/release-please) release PRs. Merging one tags the version, and the release workflow publishes it to npm with [provenance](https://docs.npmjs.com/generating-provenance-statements) once the setup in [docs/RELEASING.md](docs/RELEASING.md) is done. `0.1.0` was published by hand before this was set up, so it has no provenance. What changed in each version is in [CHANGELOG.md](CHANGELOG.md), and the maintainer steps are in [docs/RELEASING.md](docs/RELEASING.md).

## License

[MIT](LICENSE)
