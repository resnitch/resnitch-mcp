#!/usr/bin/env bash
# The node -e programs use JavaScript template literals, not shell expansions.
# shellcheck disable=SC2016
# npm-shrinkwrap.json pins the runtime dependency tree that npx installs with
# the published package, so buyers get the tree that was tested and reviewed.
#   scripts/shrinkwrap.sh          writes it from the runtime dependencies
#   scripts/shrinkwrap.sh --check  fails when it differs from pnpm-lock.yaml
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# name@version of every package in the runtime tree, one per line, sorted.
locked() {
  pnpm list --prod --depth Infinity --json | node -e '
    const seen = new Set();
    const walk = (deps = {}) => {
      for (const [name, dep] of Object.entries(deps)) {
        seen.add(`${name}@${dep.version}`);
        walk(dep.dependencies);
      }
    };
    for (const root of JSON.parse(require("fs").readFileSync(0, "utf8"))) walk(root.dependencies);
    console.log([...seen].sort().join("\n"));'
}
shrinkwrapped() {
  node -e '
    const lock = JSON.parse(require("fs").readFileSync("npm-shrinkwrap.json", "utf8"));
    const names = Object.entries(lock.packages)
      .filter(([path]) => path !== "")
      .map(([path, pkg]) => `${path.slice(path.lastIndexOf("node_modules/") + 13)}@${pkg.version}`);
    console.log([...new Set(names)].sort().join("\n"));'
}

if [ "${1:-}" = --check ]; then
  if ! diff <(locked) <(shrinkwrapped); then
    echo "npm-shrinkwrap.json does not match pnpm-lock.yaml (< pnpm, > shrinkwrap). Run scripts/shrinkwrap.sh."
    exit 1
  fi
  echo "npm-shrinkwrap.json matches the runtime tree in pnpm-lock.yaml"
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
node -e '
  const p = require("./package.json");
  console.log(JSON.stringify({ name: p.name, version: p.version, dependencies: p.dependencies }, null, 2));' >"$tmp/package.json"
(cd "$tmp" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund --loglevel error)
mv "$tmp/package-lock.json" npm-shrinkwrap.json
"$0" --check
