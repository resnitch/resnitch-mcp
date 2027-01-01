# Contributing

This repo follows the org rules in [resnitch/rules](https://github.com/resnitch/rules): every change starts with an issue, lands through a squash-merged PR with a Conventional Commits title, and is written in English.

## Setup

Requires Node.js 26 (see `.node-version`) and pnpm, at the version pinned in `package.json`. Node.js 26 no longer ships Corepack: install it with `npm install --global corepack`, then `corepack enable` installs that pnpm.

1. `pnpm install`, then `pnpm exec husky` once to install the Git hooks: lint-staged on commit, and commitlint on the commit message. The hooks are not installed by a `prepare` script, because npm would ship that script in the published package and warn every buyer about it.
2. `pnpm test` builds the bin and runs every test, including one that starts the bin over stdio.
3. To try it in an agent, point the agent at `node <repo>/dist/index.mjs` (see the README's Development section) and set `RESNITCH_API_URL` to a local API if you run one.

## Workflow

1. Pick or open an issue.
2. Branch from `main`: `<type>/<issue>-<slug>`, for example `feat/12-install-tool`.
3. Commit in small, logical steps with Conventional Commits messages; the `commit-msg` hook checks them.
4. Open a PR using the template. Link the issue with `Closes #<issue>`.

## Before opening a PR

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` pass.
- Code follows the rules in [AGENTS.md](AGENTS.md).

## When hosted CI cannot run

GitHub Actions is off until the free minutes reset on 1 January (resnitch/rules#5). Until then, and whenever hosted CI cannot run, `scripts/ci-local.sh` is the gate for every PR. Run it on the PR's head commit:

```sh
git switch <branch> && git pull
scripts/ci-local.sh --post-status <pr-number>
```

It runs the checks of `.github/workflows/ci.yml` and `pr.yml` on your machine: semgrep, `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm audit --audit-level high`, `scripts/check-secrets.sh` (trufflehog with `--no-verification` on the branch's commits and on what its merge commits add by themselves, but not inside a compressed file that only a merge adds), and the PR title and issue-link rules, read with `gh pr view`.

trufflehog skips a line with the comment `trufflehog:ignore`, so check every use of it in a review. semgrep passes when it cannot parse a file or a scan of a file times out, and the script shows that only when the check fails.

`--post-status` posts a `local-ci` commit status (success or failure, with a one-line summary) on the PR's head commit. The script refuses to post when the checkout is not that commit or has uncommitted changes. It exits non-zero only when a check fails, and it warns when your Node.js major differs from `.node-version`.

For a semgrep finding the script prints only the rule, the file and the line number, because the line itself can hold a secret. It needs Node.js, pnpm, git 2.36 or later, jq, semgrep (CI uses 1.189.0), trufflehog, and an authenticated `gh`.
