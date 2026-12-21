import { defineConfig } from "tsdown";

// One ESM file with our code. Runtime dependencies stay external: npm installs
// them with their own license files, and users get their patch releases.
export default defineConfig({
  entry: "src/index.ts",
  format: "esm",
  platform: "node",
  target: "node22",
  outDir: "dist",
  clean: true,
  deps: {
    // The output may import Node.js built-ins and these packages only. A new
    // runtime dependency needs a stated reason (AGENTS.md) and an entry here.
    onlyImport: ["@modelcontextprotocol/server", "zod"],
    // Nothing from node_modules may be bundled.
    onlyBundle: [],
  },
});
