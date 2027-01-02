#!/usr/bin/env bash
# Runs the checks of .github/workflows/ci.yml and pr.yml on this machine, for
# when hosted CI cannot run (see CONTRIBUTING.md).
#
#   scripts/ci-local.sh                     check the current commit
#   scripts/ci-local.sh --post-status 123   also post a local-ci commit status
#                                           on the head of PR #123
#
# Needs Node.js (the major in .node-version), pnpm, git, jq, semgrep, trufflehog,
# and gh for the PR checks. Works with the bash 3.2 that macOS ships.
set -o pipefail

usage() { echo "usage: scripts/ci-local.sh [--post-status <pr-number>]" >&2; exit 2; }
pr="" post=false
case "${1:-}" in
  --post-status) [ -n "${2:-}" ] || usage; pr=$2 post=true ;;
  "") ;;
  *) usage ;;
esac
cd "$(git rev-parse --show-toplevel)" || exit 2
die() { echo "ci-local: $*" >&2; exit 2; }
for tool in node pnpm git jq semgrep trufflehog; do
  command -v "$tool" >/dev/null || die "$tool is not installed"
done
notes=""
node_major=$(node --version | sed 's/^v//; s/\..*//')
if [ "$node_major" != "$(cut -d. -f1 .node-version)" ]; then
  notes="; ran on Node $node_major, CI uses $(cat .node-version)"
  echo "ci-local: warning: Node $node_major is not the $(cat .node-version) in .node-version that CI uses" >&2
fi
if [ "$(semgrep --version)" != 1.189.0 ]; then
  echo "ci-local: warning: CI runs semgrep 1.189.0, this is $(semgrep --version)" >&2
fi

# The PR, when there is one: given, or the one for the current branch.
title="" body="" author="" branch="" base_ref=main head=$(git rev-parse HEAD)
if command -v gh >/dev/null && pr_json=$(gh pr view ${pr:+"$pr"} --json number,headRefOid,baseRefName,title,body,author,headRefName 2>/dev/null); then
  pr=$(jq -r .number <<<"$pr_json")
  base_ref=$(jq -r .baseRefName <<<"$pr_json")
  title=$(jq -r .title <<<"$pr_json")
  body=$(jq -r .body <<<"$pr_json")
  author=$(jq -r .author.login <<<"$pr_json")
  branch=$(jq -r .headRefName <<<"$pr_json")
  pr_head=$(jq -r .headRefOid <<<"$pr_json")
elif $post; then
  die "cannot read PR #$pr with gh"
fi
if $post; then
  # The status describes one commit, so check exactly that commit.
  [ "$head" = "$pr_head" ] || die "HEAD is $head but PR #$pr's head is $pr_head: check out and pull the PR branch"
  [ -z "$(git status --porcelain)" ] || die "the working tree has changes: commit or stash them first"
fi

git fetch --quiet origin "$base_ref" || echo "ci-local: could not fetch origin/$base_ref, using the local copy" >&2
base=$(git merge-base "origin/$base_ref" HEAD) || die "no common history with origin/$base_ref"

logs=$(mktemp -d "${TMPDIR:-/tmp}/ci-local.XXXXXX") || die "cannot create a log folder in ${TMPDIR:-/tmp}"
finished=false
status() { # state, description; gh reads its own token, nothing here prints it
  gh api --silent "repos/{owner}/{repo}/statuses/$head" -f state="$1" -f context=local-ci -f description="$2" ||
    echo "ci-local: could not post the status" >&2
}
cleanup() {
  if $post && ! $finished; then status error "ci-local stopped before it finished"; fi
  if $finished && [ -z "$failed" ]; then rm -rf "$logs"; fi # keep the logs of a failure
}
trap cleanup EXIT
trap 'exit 130' INT TERM
if $post; then status pending "ci-local is running"; fi

passed=0 failed="" not_run=""
run() { # name, command...: runs one check, logs its output, prints the tail on failure
  local name=$1; shift
  printf '%-22s' "$name"
  if "$@" >"$logs/$name.log" 2>&1; then
    echo PASS; passed=$((passed + 1))
  else
    echo "FAIL (log: $logs/$name.log)"; failed="$failed${failed:+, }$name"
    tail -n 40 "$logs/$name.log" | sed 's/^/    /'
  fi
}

# --- CI, job check ----------------------------------------------------------
semgrep_scan() { # prints where a finding is, not the line itself: it can hold a secret, and the log is kept
  semgrep scan --config p/default --error --metrics off --json 2>/dev/null |
    jq -r '((.results[] | "\(.check_id) in \(.path):\(.start.line)"), (.errors[] | "\(.level) while scanning \(.path // "")")) | gsub("[[:cntrl:]]"; " ")'
  local rc="${PIPESTATUS[*]}"
  case "$rc" in
    "0 0") return 0 ;;
    "1 0") echo "semgrep found the problems above. For the details, which can include a secret, run semgrep scan --config p/default --metrics off." ;;
    *) echo "semgrep did not finish (semgrep and jq exit codes: $rc). To see why, run semgrep scan --config p/default --metrics off." ;;
  esac
  return 1
}
run semgrep semgrep_scan
run install pnpm install --frozen-lockfile
run shrinkwrap scripts/shrinkwrap.sh --check
run lint pnpm lint
run typecheck pnpm typecheck
run test pnpm test
run build pnpm build
run audit pnpm audit --audit-level high

run secrets scripts/check-secrets.sh "$base" "$head"

# --- PR checks ----------------------------------------------------------------
if [ -n "$pr" ]; then
  pr_title() { # the types pr.yml allows (resnitch/rules commits.md)
    echo "$title"
    grep -Eq '^(feat|fix|perf|refactor|docs|test|build|ci|chore|revert)(\(.*\))?!?: .+' <<<"$title" ||
      { echo "The title is not a Conventional Commits header with an allowed type."; return 1; }
  }
  issue_link() {
    # gh names Dependabot app/dependabot; the workflow sees dependabot[bot].
    if [ "$author" = app/dependabot ] || [ "${branch#release-please--}" != "$branch" ]; then echo "bot PR, skipped"; return 0; fi
    grep -Eiq '(close[sd]?|fix(e[sd])?|resolve[sd]?|refs?) #[0-9]+' <<<"$body" ||
      { echo "Add 'Closes #<issue>' or 'Refs #<issue>' to the PR description."; return 1; }
  }
  run pr-title pr_title
  run issue-link issue_link
else
  not_run="pr-title, issue-link (no PR)"
fi

skipped=${not_run:+; not run: $not_run}
if [ -z "$failed" ]; then state=success summary="$passed passed$skipped$notes"
else state=failure summary="failed: $failed; $passed passed$skipped$notes"; fi
echo "$state: $summary"
if $post; then status "$state" "$(cut -c1-140 <<<"$summary")"; fi
finished=true
[ "$state" = success ]
