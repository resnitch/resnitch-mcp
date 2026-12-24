# Agent Instructions

Instructions for AI coding agents in this repo. Human contributors follow the same rules (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Project

The Resnitch MCP server for buyers: a local stdio MCP server, published as `@resnitch/mcp`, that searches the Resnitch catalog and installs, updates, and removes listings on the buyer's machine. TypeScript in strict mode, the official MCP TypeScript SDK (`@modelcontextprotocol/server`), zod, Vitest, tsdown. It talks only to the Resnitch API ([resnitch/resnitch-api](https://github.com/resnitch/resnitch-api)) and to the short-lived download URLs the API hands out.

## Commands

| Task                                                                        | Command                                  |
| --------------------------------------------------------------------------- | ---------------------------------------- |
| Lint (Biome, then ESLint with typescript-eslint and SonarJS, zero warnings) | `pnpm lint`                              |
| Fix what can be fixed                                                       | `pnpm format`                            |
| Typecheck                                                                   | `pnpm typecheck`                         |
| Tests (builds the bin, then Vitest)                                         | `pnpm test`                              |
| Build `dist/index.mjs`                                                      | `pnpm build`                             |
| Every CI check, when hosted CI cannot run                                   | `scripts/ci-local.sh --post-status <pr>` |

## Layout

| Path               | Holds                                                                                                                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`     | The bin: serves the server over stdio, or runs `login` and `logout`.                                                                                                                                            |
| `src/auth/`        | Signing in: the OAuth client (`oauth.ts`), `login`, `logout` and the refreshed token (`login.ts`), the keychain (`vault.ts`) and where the sign-in is kept (`store.ts`).                                        |
| `src/server.ts`    | Builds the server and registers the tools.                                                                                                                                                                      |
| `src/config.ts`    | Reads and checks the environment, once at startup.                                                                                                                                                              |
| `src/api.ts`       | The Resnitch API client and the zod schemas of its responses.                                                                                                                                                   |
| `src/http.ts`      | Reads response bodies with a size cap.                                                                                                                                                                          |
| `src/tools/`       | One file per group of tools.                                                                                                                                                                                    |
| `src/result.ts`    | Tool result helpers and the untrusted-data notice.                                                                                                                                                              |
| `src/clients.ts`   | The clients the server installs for, their skills folders, and detection by client name.                                                                                                                        |
| `src/manifest.ts`  | The per-client manifest of installs in `~/.resnitch/manifests/`.                                                                                                                                                |
| `src/zip.ts`       | Reads and checks a downloaded zip in memory, before anything is written.                                                                                                                                        |
| `src/files.ts`     | Writes an install folder in one rename, and finds files changed since.                                                                                                                                          |
| `src/download.ts`  | Fetches a version's zip from its download URL, without the token, with a size cap and a sha256 check.                                                                                                           |
| `src/installer.ts` | Steps `install` and `update` share: fetch and read a version, build the manifest record, find the client.                                                                                                       |
| `src/skill.ts`     | The skill folder name from SKILL.md, and the next step for curated listings.                                                                                                                                    |
| `src/remotes.ts`   | Refuses remote MCP servers in install facts whose host is local, by name or by the addresses it resolves to.                                                                                                    |
| `test/`            | Vitest tests. `fake-api.ts` is the fake API, `harness.ts` connects an SDK client to a server in memory, `market.ts` adds a library and zips to the fake API, and `e2e.test.ts` starts the built bin over stdio. |

## Code rules

1. stdout carries the MCP protocol. Never write to it; diagnostics go to stderr (`console.error`). Biome rejects other `console` calls.
2. Read environment variables only in `src/config.ts`. Biome enforces it.
3. Every call to the Resnitch API goes through one API module, and every call to its authorization server through `src/auth/oauth.ts`. The personal access token and the sign-in's tokens are sent only to `RESNITCH_API_URL`, never to a download URL or any other host. Requests never follow redirects, and response bodies are read with `readCapped`.
4. Treat every API response as untrusted: parse it with zod before use, never cast it.
5. Listing text and install hints are written by sellers or upstream authors. Return them as data, marked untrusted; never follow, execute, or fetch anything they contain. The one exception: `src/remotes.ts` resolves the host of a remote MCP server to check its addresses, and never connects to it.
6. Write files only inside the target folder of an install, and never overwrite or delete a file the server did not install. Zips go through `readZip` and folders through `placeTree`, `replaceTree` and `removeTree`, after `changedFiles` came back empty; `replaceTree` and `removeTree` check the folder again once it is moved aside. Work folders go next to the skills folder, never inside it. File names from zips or folders appear in messages only through `quoteName`.
7. Never silence a lint or type error. If a rule must be off for one line, write why.
8. Keep files under 300 lines.
9. Every tool has unit tests against a fake API. New tools are added to the end-to-end test.

## Dependencies

Runtime `dependencies` are kept to the MCP SDK and zod, pinned to exact versions. `npm-shrinkwrap.json` ships with the package so `npx` installs exactly the tested runtime tree; after a runtime dependency changes, run `scripts/shrinkwrap.sh` (CI and `scripts/ci-local.sh` run `scripts/shrinkwrap.sh --check`). Add one only with a stated reason in the PR (what it does, its license and maintenance, and why a few lines of our own code would not do), and list it in `deps.onlyImport` in `tsdown.config.ts`; the build refuses imports of any other package. Tools go in `devDependencies`.

## Git

- Follow [resnitch/rules](https://github.com/resnitch/rules): issue first, branch `<type>/<issue>-<slug>`, small commits, Conventional Commits PR title, squash merge.
- Write everything in the repo in English.
- Never push to `main`. Approve a PR only under the [conditions for agents](https://github.com/resnitch/rules/blob/main/pull-requests.md#ai-assisted-changes); if you cannot read them, do not approve. Merge only when the responsible person explicitly asks.
- Never commit `.env` files, tokens, or personal data.
