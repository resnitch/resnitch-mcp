# Releasing

Releases follow [resnitch/rules releases.md](https://github.com/resnitch/rules/blob/main/releases.md). `.github/workflows/release.yml` runs on every push to `main`:

1. The `release-please` job opens or updates a release PR with the next version and the new `CHANGELOG.md` entries. `feat` and `fix` commits are listed and bump the version; other types are left out. While the version is `0.x`, a `feat` or a breaking change bumps the minor and a `fix` the patch.
2. Merging the release PR creates the `vX.Y.Z` tag and the GitHub release.
3. The `publish` job checks out that tag, runs `pnpm install --frozen-lockfile`, `scripts/shrinkwrap.sh --check` and `pnpm test`, then `npm publish --provenance`. npm trusted publishing signs it in with a short-lived OIDC token, so the repository holds no npm token.

## How to release

1. Review the release PR, and reword its changelog entries if needed.
2. GitHub does not run CI on PRs that the workflow opens, so run `scripts/ci-local.sh --post-status <pr>` on it.
3. Merge it. If the `npm` environment requires approval, approve the `publish` job.

Never create, move or delete a release tag by hand. To fix a bad release, ship a new version.

## One-time setup

### npmjs.com

A maintainer of `@resnitch/mcp` in the `resnitch` npm organization:

1. Opens the package's Settings, then Trusted publishing, and adds a GitHub Actions publisher:
   - Organization or user: `resnitch`
   - Repository: `resnitch-mcp`
   - Workflow filename: `release.yml`
   - Environment name: `npm`
   - Allowed actions: allow `npm publish`.

   The fields are case-sensitive, and npm does not check them on save: a mistake shows up as `ENEEDAUTH` when the job publishes. A new publisher expires unless it publishes within 2 days, so add it shortly before merging the first release PR.
2. Then, in Settings, Publishing access, selects "Require two-factor authentication and disallow tokens". Trusted publishing keeps working.
3. Revokes any npm token made for the manual `0.1.0` publish.

### GitHub

A repository admin:

1. Settings, Environments: creates `npm`, with deployment branches limited to `main`. Required reviewers are optional; with them, each publish waits for approval.
2. Settings, Actions, General: turns on "Allow GitHub Actions to create and approve pull requests", so release-please can open the release PR.
3. Enables Actions for the repository once the minutes reset (resnitch/rules#5). `release.yml` is active from then on.
