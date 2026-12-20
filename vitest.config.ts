import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: [
      "agent/**/*.test.{ts,tsx}",
      "agent/**/evals/**/*.spec.{ts,tsx}",
      "services/**/__tests__/**/*.test.{ts,tsx}",
      "shared/**/__tests__/**/*.test.{ts,tsx}",
      "scripts/**/__tests__/**/*.test.{ts,tsx}",
      "tests/**/*.test.{ts,tsx}",
    ],
    setupFiles: ["./tests/setup.ts"],
    coverage: {
      provider: "v8",
      // text-summary prints the totals in the CI log; lcov + json-summary are
      // uploaded as a build artifact by ci.yml (#672, #673).
      reporter: ["text", "text-summary", "lcov", "json-summary", "html"],
      reportsDirectory: "./coverage",
      // Still write the report when a test fails so the artifact is available
      // for debugging the failing run.
      reportOnFailure: true,
      include: [
        "agent/**/*.ts",
        "services/**/*.ts",
        "shared/**/*.ts",
        "scripts/**/*.ts",
        "server.ts",
      ],
      exclude: ["**/*.d.ts", "**/node_modules/**", "**/__tests__/**", "**/test/**"],
      // Baseline gate (#672): set just under measured coverage at the time of
      // introduction (lines/statements 54.4%, branches 75.6%, functions 76.5%)
      // so it blocks regressions without failing today's build. Ratchet these
      // up as coverage improves; never lower them to make a PR pass.
      thresholds: {
        lines: 50,
        statements: 50,
        branches: 70,
        functions: 70,
      },
    },
  },
});
