#!/usr/bin/env bash
# Scans the commits between a base and a head for secrets with trufflehog, for
# hosted CI and scripts/ci-local.sh. It fails when it finds one and when the
# scan is not complete. It prints where a secret is, never its value.
#
#   scripts/check-secrets.sh <base> <head>
#
# Needs git 2.36 or later, jq, and trufflehog, or Docker when TRUFFLEHOG_IMAGE
# names the image to run instead. Works with the bash 3.2 that macOS ships.
set -o pipefail

[ $# -eq 2 ] || { echo "usage: scripts/check-secrets.sh <base> <head>" >&2; exit 2; }
fail() { printf '%s\n' "$@"; exit 1; }
command -v jq >/dev/null || fail "jq is not installed."
# A local git replace or an old grafts file could turn a merge into a normal commit and hide it
# from the scan. git prints a hint when the grafts file exists, so this one does not.
export GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/nonexistent/grafts
cd "$(git rev-parse --show-toplevel)" || exit 1
head=$(git rev-parse --verify --quiet "$2^{commit}") || fail "There is no commit $2 in this clone."
base=$(git merge-base "$1" "$head") || fail "git cannot compare $2 with $1 in this clone." \
  "Fetch the base branch, or run git fetch --unshallow in a shallow clone."
if [ "$base" = "$head" ]; then echo "No commits to scan."; exit 0; fi

if ! { shallow=$(git rev-parse --git-path shallow) && commits=$(git rev-list "$base..$head") &&
  merges=$(git rev-list --merges "$base..$head") &&
  octopus=$(git rev-list --min-parents=3 "$base..$head"); }; then
  fail "git cannot list the commits of the branch."
fi
# A shallow clone can end inside the branch: the commits before that would not be scanned.
if [ -s "$shallow" ] && grep -qxFf "$shallow" <<<"$commits"; then
  fail "This clone does not have the whole history of the branch. Run git fetch --unshallow first."
fi
# Git cannot show what such a merge adds by itself, so it would not be scanned.
if [ -n "$octopus" ]; then
  fail "These merges have more than two parents. Merge one branch at a time instead:" "$octopus"
fi

log=$(mktemp "${TMPDIR:-/tmp}/check-secrets.XXXXXX") || fail "Cannot create a log file."
trap 'rm -f "$log"' EXIT

repo=$PWD
if [ -n "${TRUFFLEHOG_IMAGE:-}" ]; then
  repo=/repo
  # As the user who owns the checkout, or git in the container refuses to read it.
  trufflehog() {
    docker run --rm -i --user "$(id -u):$(id -g)" -v "$PWD:/repo:ro" "$TRUFFLEHOG_IMAGE" "$@"
  }
fi

errors() { # what went wrong, from trufflehog's log, or its end when it names no error
  local found
  found=$(grep '"level":"error"' "$log" |
    jq -r '"\(.msg): \(.error // .errors // "")\(if .path then " (\(.path))" else "" end)" | gsub("[[:cntrl:]]"; " ")')
  if [ -n "$found" ]; then echo "$found"; else tail -n 5 "$log"; fi
}

# The output keeps control characters out of file names: a line that starts with :: is a command
# to GitHub. --no-verification keeps found credentials from being sent to the services they belong to.
scan() { # where (for findings without a file), fewest chunks, trufflehog arguments...
  local where=$1 least=$2 rc chunks; shift 2
  trufflehog "$@" --no-update --no-verification --fail --json 2>"$log" |
    jq -r --arg where "$where" '.DetectorName + " in " + (.SourceMetadata.Data.Git? |
      if . then "\(.file // "the commit message"):\(.line) (commit \(.commit[0:12]))" else $where end) |
      gsub("[[:cntrl:]]"; " ")'
  rc=${PIPESTATUS[0]}
  if [ "$rc" -eq 183 ]; then echo "trufflehog found secrets."; return 1; fi
  # trufflehog also exits with 0 when it could not read the commits, or only some of them.
  chunks=$(sed -n 's/.*"msg":"finished scanning","chunks":\([0-9]*\).*/\1/p' "$log" | tail -n 1)
  if [ "$rc" -ne 0 ] || grep -q '"level":"error"' "$log" || [ "${chunks:-0}" -lt "$least" ]; then
    echo "The scan of $where may not be complete (trufflehog exit code $rc, chunks: ${chunks:-none}, expected at least $least):"
    errors
    echo "If commits are missing here, use a full clone. Otherwise run it again."
    return 1
  fi
  echo "$where: $chunks chunks, no secrets."
}

# Every commit gives at least one chunk, its message, so fewer chunks mean that commits are missing.
count=$(wc -l <<<"$commits")
scan "the branch" "$((count))" git "file://$repo" --since-commit "$base" --branch "$head" || exit 1

# trufflehog skips what only a merge commit adds, such as a conflict resolved by hand.
# The options keep git settings and .gitattributes from hiding lines. A NUL byte would make
# trufflehog see a binary, and without LC_ALL=C macOS stops at text that is not UTF-8. git can
# print an error, show nothing and still exit with 0, so anything it prints there fails the scan.
for commit in $merges; do
  change=$(git show --no-show-signature --remerge-diff --no-color --text --no-textconv --format= "$commit" 2>"$log" |
    LC_ALL=C tr -d '\0' | LC_ALL=C sed -n 's/^+//p') && [ ! -s "$log" ] ||
    fail "git cannot show merge $commit:" "$(cat "$log")"
  [ -n "$change" ] || continue
  scan "merge commit $commit" 1 stdin <<<"$change" || exit 1
done
