#!/usr/bin/env bash
# The node -e programs use JavaScript template literals, not shell expansions.
# shellcheck disable=SC2016
# npm-shrinkwrap.json pins the runtime dependency tree that npx installs with
# the published package, so buyers get the tree that was tested and reviewed.
#   scripts/shrinkwrap.sh          writes it from the runtime dependencies
#   scripts/shrinkwrap.sh --check  fails when a version or integrity hash differs
#                                  from pnpm-lock.yaml, or a package is not from
#                                  the npm registry
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

registry=https://registry.npmjs.org/

# "name@version integrity" of every package in the runtime tree, one per line,
# sorted; the integrity comes from the packages section of pnpm-lock.yaml.
locked() {
  pnpm list --prod --depth Infinity --json | node -e '
    const fs = require("fs");
    const integrity = new Map();
    const entry = /^  '"'"'?([^\s'"'"']+?)'"'"'?:\n    resolution: \{integrity: ([^,}\s]+)/gm;
    for (const [, key, hash] of fs.readFileSync("pnpm-lock.yaml", "utf8").matchAll(entry)) integrity.set(key, hash);
    const seen = new Set();
    const walk = (deps = {}) => {
      for (const [name, dep] of Object.entries(deps)) {
        const key = `${name}@${dep.version}`;
        seen.add(`${key} ${integrity.get(key) ?? "no-integrity-in-pnpm-lock"}`);
        walk(dep.dependencies);
      }
    };
    for (const root of JSON.parse(fs.readFileSync(0, "utf8"))) walk(root.dependencies);
    console.log([...seen].sort().join("\n"));'
}
# The same lines from npm-shrinkwrap.json; fails when a package comes from
# anywhere but the npm registry.
shrinkwrapped() {
  REGISTRY=$registry node -e '
    const lock = JSON.parse(require("fs").readFileSync("npm-shrinkwrap.json", "utf8"));
    const lines = new Set();
    for (const [path, pkg] of Object.entries(lock.packages)) {
      if (path === "") continue;
      if (!String(pkg.resolved).startsWith(process.env.REGISTRY)) {
        console.error(`${path} resolves to ${pkg.resolved}, not ${process.env.REGISTRY}`);
        process.exit(1);
      }
      lines.add(`${path.slice(path.lastIndexOf("node_modules/") + 13)}@${pkg.version} ${pkg.integrity}`);
    }
    console.log([...lines].sort().join("\n"));'
}

if [ "${1:-}" = --check ]; then
  expected=$(locked)
  actual=$(shrinkwrapped) || exit 1
  if ! diff <(echo "$expected") <(echo "$actual"); then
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
(cd "$tmp" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund --loglevel error --registry "$registry")
mv "$tmp/package-lock.json" npm-shrinkwrap.json
"$0" --check
