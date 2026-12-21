import js from "@eslint/js";
import simpleImportSort from "eslint-plugin-simple-import-sort";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "coverage/**",
      "dashboard/**",
      "data/**",
      "load/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    plugins: {
      "simple-import-sort": simpleImportSort,
    },
    rules: {
      // TypeScript and tsc -b handle undefined globals/identifiers cleanly.
      "no-undef": "off",
      "no-unused-vars": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],

      // Surfaced as warnings so existing code can be cleaned up incrementally
      // without blocking CI; new code should keep zero warnings.
      "simple-import-sort/imports": "warn",
      "simple-import-sort/exports": "warn",
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-require-imports": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "no-control-regex": "warn",
      "no-useless-escape": "warn",
      "prefer-const": "warn",
    },
  },
  {
    // Type-checked rules scoped to source files included in tsconfig.json / shared/tsconfig.json.
    files: ["server.ts", "agent/**/*.ts", "services/**/*.ts", "shared/**/*.ts"],
    ignores: ["**/__tests__/**", "**/tests/**", "**/evals/**", "**/*.test.ts", "**/*.spec.ts"],
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.json", "./shared/tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "warn",
    },
  },
);
