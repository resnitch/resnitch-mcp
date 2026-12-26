# Releasing

Releases follow [resnitch/rules releases.md](https://github.com/resnitch/rules/blob/main/releases.md). `.github/workflows/release.yml` runs on every push to `main`:

1. The `release-please` job opens or updates a release PR with the next version and the new `CHANGELOG.md` entries. `feat` and `fix` commits are listed and bump the version; other types are left out. While the version is `0.x`, a `feat` or a breaking change bumps the minor and a `fix` the patch.
2. Merging the release PR creates the `vX.Y.Z` tag and the GitHub release.
3. The `build` job checks out the tagged commit, runs `pnpm install --frozen-lockfile`, `scripts/shrinkwrap.sh --check` and `pnpm test`, then `npm pack`, which runs the `prepack` build. It uploads the tarball as the `tarball` artifact, kept for 30 days, and passes on its file name and SHA-256. This job cannot request an OIDC token, so the dev dependencies that run in it cannot request one either. They can still change what goes into the tarball, which the `publish` job ships: look at the `tarball` artifact before you approve the `npm` environment.
4. The `publish` job waits for a reviewer of the `npm` environment. Then it downloads the tarball and checks its SHA-256. It unpacks the tarball once into its own folder, which must hold only `package/` and no links, and checks that `package/package.json` names `@resnitch/mcp` and sets no npm option but `access`: npm applies `publishConfig` from the package it publishes, also to the token exchange, and tar and npm can read one tarball differently. Then it runs `npm publish ./unpacked/package --provenance --ignore-scripts`, so npm publishes the files that were checked. npm packs them again, so the published file can have another SHA-256 than the `tarball` artifact. It has no checkout, no install and no repository script: only npm and GitHub's own actions run while it can request the OIDC token. npm trusted publishing exchanges that short-lived token for a publish token, so the repository holds no npm token.

## How to release

1. Review the release PR, and check the version number in its title. A `Release-As:` or `BREAKING CHANGE:` line in the description of any PR merged since the last release can change it, even in text that Dependabot quotes from an upstream changelog: a squash merge puts the PR description in the commit body, and release-please reads every commit body.
2. To reword the changelog, edit both places: the PR description, which becomes the GitHub release notes, and `CHANGELOG.md` on the release branch. Do it right before merging, because the next push to `main` regenerates the release PR and can overwrite both edits. Then do step 3 again on the new head commit.
3. GitHub holds the CI runs of a PR opened or updated with `GITHUB_TOKEN` until someone with write access selects "Approve workflows to run" on the PR, so select it. While the ruleset on `main` requires the `local-ci` status, also run `gh pr checkout <pr>`, then `scripts/ci-local.sh --post-status <pr>`.
4. Merge it. After the `build` job, the `publish` job waits for a reviewer of the `npm` environment other than the person who merged. Approve or reject it soon. The concurrency group covers the whole workflow, and a run that waits for a reviewer most likely keeps it, so the runs of later pushes to `main` wait too and the release PR does not update. GitHub's docs do not say so; watch it on the first release.

Never create, move or delete a release tag by hand. To fix a bad release, ship a new version.

The first release PR's changelog compares against `v0.1.0`, a tag that does not exist because `0.1.0` was published by hand. Reword or drop that link in both places, as in step 2.

## If the build or the publish fails

The tag and the GitHub release exist before the `build` and `publish` jobs run, so a failed job leaves a release that is not on npm. Do not touch the tag.

- When `publish` fails for a cause outside the repository, for example the trusted publisher's fields after an `ENEEDAUTH`, fix it, then re-run only the `publish` job from the Actions tab: "Re-run failed jobs", or the re-run icon next to the job. It waits for a reviewer of `npm` again, then publishes the same tarball: the outputs of the `build` job and its artifact stay with the run. GitHub allows re-runs for 30 days after the first run, and the artifact is kept as long.
- When `build` fails for a cause outside the repository, for example a registry outage during the install, "Re-run failed jobs" runs `build` again, then `publish`.
- npm does not let you edit a trusted publisher. Delete it and add a new one, which again must publish within 2 days.
- Do not use "Re-run all jobs". `release-please` runs again, finds the release already made and sets no `release_created`, so `build` and `publish` are skipped and the run ends green with nothing published.
- A re-run uses the same commit as the first run, so a fix merged after the release, for example for a test that fails at the tagged commit, is not in it. Ship a new version with the fix. A `ci`, `build` or `docs` fix opens no release PR, because those types are hidden; put a `Release-As: X.Y.Z` line, with the next patch version, as the last line of that PR's description, and only when no release PR is open. release-please reads the line only as a footer: at the top, in the middle, or right above a "Generated with" line it is ignored. While a release PR is open, leave the line out: that release PR ships the fix too, and the line would change its version. (Both seen in a simulation with the pinned action, resnitch-mcp#30.)
- If the `release-please` job itself fails after it created the release, for example while it comments on or relabels the release PR, `build` and `publish` are skipped. No re-run brings it back, because a re-run also finds the release already made. Ship a new version. The next run fails once too, with `already_exists`, and opens no release PR, but it moves the label to `autorelease: tagged`, so the run after it works. To clear this before the new version, re-run the failed job once and expect it to fail. (Seen in a simulation with the pinned action, resnitch-mcp#30.)

## One-time setup

Do the GitHub steps first. A workflow that names an environment that does not exist creates it with no protection rules, so `npm` should have its rules before npm trusts the workflow.

### GitHub

1. A repository admin, in Settings, Environments, creates `npm`:
   - Deployment branches and tags: "Selected branches and tags", with one branch rule for `main`. npm does not check which branch a job runs from, so this rule is what stops a branch with an edited `release.yml` from publishing. Do not pick "Protected branches only": with it, GitHub lets every branch deploy when the repository has no branch protection rule, and this repository protects `main` with a ruleset instead.
   - Required reviewers: at least two maintainers, with "Prevent self-review" selected, so each publish waits for someone other than the person who merged the release PR. The ruleset on `main` requires no approvals, so without this one person can merge and publish alone.
   - Clear "Allow administrators to bypass configured protection rules". It is on by default, and the people who merge here are admins, so with it one of them can skip the review and publish alone. An admin can still change the environment itself, which shows in the audit log.
2. An organization owner, in the organization's Settings, Actions, General, turns on "Allow GitHub Actions to create and approve pull requests", so release-please can open the release PR. Then a repository admin checks the same setting in the repository's Settings, Actions, General, and turns it on there if it is off: GitHub documents the inheritance only for new repositories. Both are off today.
3. A repository admin enables Actions for the repository once the minutes reset (resnitch/rules#5). `release.yml` is active from then on.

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
