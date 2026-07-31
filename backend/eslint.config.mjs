import js from "@eslint/js";
import tseslint from "typescript-eslint";

/**
 * Lint is a gate stage, so it is deliberately small and non-negotiable: no unused
 * code, no accidental `any` leaking through, no floating promises in the orchestrator
 * (a dropped await there is a task that silently never finishes).
 */
export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "**/*.mjs"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-console": "off",
    },
  },
  {
    // Scripts and tests are allowed to be a bit looser.
    files: ["test/**/*.ts", "scripts/**/*.ts"],
    rules: { "@typescript-eslint/no-non-null-assertion": "off" },
  },
);
