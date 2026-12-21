// Branch commits follow Conventional Commits with the types in resnitch/rules commits.md.
export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "type-enum": [
      2,
      "always",
      ["feat", "fix", "perf", "refactor", "docs", "test", "build", "ci", "chore", "revert"],
    ],
    "header-max-length": [2, "always", 72],
    // Bodies may hold long links and command lines.
    "body-max-line-length": [0],
  },
};
