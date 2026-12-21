import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

// Biome formats and runs the general lint rules. ESLint adds the rules that
// need type information (typescript-eslint strictTypeChecked) and SonarJS.
export default tseslint.config(
  { ignores: ["dist/", "coverage/", "*.mjs"] },
  {
    files: ["**/*.ts"],
    extends: [tseslint.configs.strictTypeChecked, sonarjs.configs.recommended],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
);
