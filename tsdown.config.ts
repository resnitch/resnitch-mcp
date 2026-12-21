import { defineConfig } from "tsdown";

// One ESM file with every dependency bundled, so `npx -y @resnitch/mcp`
// installs nothing else and runs exactly the code that was reviewed and tested.
export default defineConfig({
  entry: "src/index.ts",
  format: "esm",
  platform: "node",
  target: "node22",
  outDir: "dist",
  clean: true,
  deps: {
    // The output may import Node.js built-ins only.
    onlyImport: [],
    onlyBundle: false,
  },
});
